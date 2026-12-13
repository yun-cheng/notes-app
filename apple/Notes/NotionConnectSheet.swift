import NotesKit
import SwiftUI

private let notionLinksMetaKey = "notion:links"

@MainActor
enum NotionSyncEngine {
    static func readLocalLinks(model: AppModel) async -> [ExternalImporters.LinkedNotionSource] {
        (try? await model.repo.meta(notionLinksMetaKey, as: [ExternalImporters.LinkedNotionSource].self)) ?? []
    }

    static func writeLocalLinks(model: AppModel, links: [ExternalImporters.LinkedNotionSource]) async {
        try? await model.repo.setMeta(notionLinksMetaKey, links)
    }

    static func syncLinksRegistry(model: AppModel) async -> [ExternalImporters.LinkedNotionSource] {
        let local = await readLocalLinks(model: model)
        guard let remote = await model.api.fetchIntegrationSyncedLinks(provider: "notion") else { return local }
        let res = ExternalImporters.reconcileNotionLinks(local: local, remote: remote)
        if res.changed { await writeLocalLinks(model: model, links: res.next) }
        for item in res.pushToServer {
            await model.api.upsertIntegrationSyncedLink(
                provider: "notion",
                sourceId: item.id,
                sourceType: item.type,
                title: item.title,
                vaultId: item.vaultId,
                lastSyncedAt: item.lastSyncedAt
            )
        }
        return res.next
    }

    static func syncSource(
        model: AppModel,
        source: ExternalImporters.LinkedNotionSource
    ) async throws -> (added: Int, updated: Int) {
        guard let vault = model.vault(source.vaultId),
              !vault.isWithheld,
              !model.lockedVaults.contains(vault.id),
              vault.canPost else {
            throw IntegrationAPIError(message: "Unlock “\(model.vault(source.vaultId)?.name ?? "the destination space")” first.")
        }
        var tagCache: [String: String] = [:]
        let meAuthor = model.account.map { CardAuthor(id: $0.id, name: $0.name, picture: $0.picture) }
        var cursor: String? = nil
        var pagesLoop = 0
        var added = 0
        var updated = 0

        while pagesLoop < 50 {
            pagesLoop += 1
            let res = try await model.api.pullNotionTarget(
                targetId: source.id,
                targetType: source.type,
                since: source.lastSyncedAt > 0 ? source.lastSyncedAt : nil,
                startCursor: cursor
            )
            for page in res.pages {
                let cid = ExternalImporters.notionCardId(vaultId: vault.id, notionPageId: page.id)
                let converted = ExternalImporters.notionBlocksToDoc(page.blocks ?? [])
                var mediaNodes: [JSONValue] = []
                var firstKind: String? = nil
                for (idx, ref) in converted.media.enumerated() {
                    let attId = ExternalImporters.notionAttachmentId(vaultId: vault.id, notionPageId: page.id, mediaIndex: idx, mediaName: ref.name)
                    guard let raw = await model.api.downloadNotionMedia(url: ref.url) else { continue }
                    let fallbackMime: String = switch ref.kind {
                    case "photo": "image/jpeg"
                    case "video": "video/mp4"
                    case "audio": "audio/mpeg"
                    default: "application/octet-stream"
                    }
                    let inferred = WhatsAppImport.mimeOf(ref.name)
                    let mime = inferred.isEmpty ? fallbackMime : inferred
                    if let saved = await attachImportedMediaData(raw, displayName: ref.name, mimeHint: mime, vaultId: vault.id, model: model, givenId: attId) {
                        mediaNodes.append(saved.node)
                        if firstKind == nil { firstKind = saved.mediaKind }
                    }
                }
                let bodyBlocks = converted.content["content"]?.arrayValue ?? []
                let allBlocks = mediaNodes + bodyBlocks
                let doc: JSONValue = ["type": "doc", "content": .array(allBlocks.isEmpty ? [["type": "paragraph"]] : allBlocks)]
                let tagIds = await resolveImportTagIds(model: model, vaultId: vault.id, names: page.tags ?? [], cache: &tagCache, group: nil, undoable: false)

                let pageTitle = page.title
                let pageEditedAt = page.editedAt ?? 0
                let mediaKindSnapshot = firstKind
                if (try? await model.repo.isKept(cid)) == true {
                    _ = try await model.repo.update(cid, auto: true, undoable: false, notify: false) { card in
                        card.title = pageTitle
                        card.content = doc
                        if !tagIds.isEmpty {
                            var merged = card.tags
                            for t in tagIds where !merged.contains(t) { merged.append(t) }
                            card.tags = merged
                        }
                        if pageEditedAt > 0 { card.payload["editedAt"] = .int(pageEditedAt) }
                        if let k = mediaKindSnapshot { card.payload["media"] = .string(k) }
                    }
                    updated += 1
                } else {
                    var extra: [String: JSONValue] = [:]
                    if let meAuthor { extra["author"] = meAuthor.json }
                    if pageEditedAt > 0 { extra["editedAt"] = .int(pageEditedAt) }
                    if let k = mediaKindSnapshot { extra["media"] = .string(k) }
                    _ = try await model.repo.createNote(
                        id: cid,
                        title: pageTitle,
                        content: doc,
                        tags: tagIds,
                        vaultId: vault.id,
                        createdAt: (page.createdAt ?? 0) > 0 ? page.createdAt : nil,
                        extra: extra,
                        undoable: false,
                        notify: false
                    )
                    added += 1
                }
            }
            if res.hasMore != true || (res.nextCursor ?? "").isEmpty { break }
            cursor = res.nextCursor
        }
        if added > 0 || updated > 0 {
            await model.refresh()
            Task { await Attachments.shared.upload(model: model) }
            model.sync?.schedule(after: 0)
        }
        return (added, updated)
    }
}

/// Desktop-first background Notion auto-sync coordinator: claims the `notion` lease on macOS (`mac_desktop`, priority 30,
/// preempting web & mobile) and silently syncs linked Notion pages/databases every 10 minutes.
@MainActor
final class NotionAutoSyncService {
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
        let key = "notes.notion.deviceId"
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
            // Initial grace delay so app launch & vault sync finish first.
            try? await Task.sleep(for: .seconds(12))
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
            Task { await api.releaseIntegrationSyncLease(provider: "notion", deviceId: devId) }
        } else {
            activeDeviceId = nil
        }
        accountId = ""
        boundModel = nil
    }

    private func runPass(model: AppModel, deviceId: String, expectedAccount: String) async {
        guard self.accountId == expectedAccount, let st = try? await model.api.notionStatus(), st.connected else { return }
        guard self.accountId == expectedAccount else { return }
        let links = await NotionSyncEngine.syncLinksRegistry(model: model)
        guard self.accountId == expectedAccount, !links.isEmpty else { return }
        guard let lease = await model.api.claimIntegrationSyncLease(provider: "notion", deviceId: deviceId, platform: Self.platformName),
              self.accountId == expectedAccount,
              lease.isLeader else { return }
        var updatedLinks = links
        for idx in updatedLinks.indices {
            guard self.accountId == expectedAccount else { return }
            let src = updatedLinks[idx]
            guard let vault = model.vault(src.vaultId), !vault.isWithheld, !model.lockedVaults.contains(vault.id), vault.canPost else {
                continue
            }
            if (try? await NotionSyncEngine.syncSource(model: model, source: src)) != nil {
                guard self.accountId == expectedAccount else { return }
                let now = Int64(Date().timeIntervalSince1970 * 1000)
                let next = ExternalImporters.LinkedNotionSource(
                    id: src.id, type: src.type, title: src.title, vaultId: src.vaultId, lastSyncedAt: now, updatedAt: now
                )
                updatedLinks[idx] = next
                await NotionSyncEngine.writeLocalLinks(model: model, links: updatedLinks)
                await model.api.upsertIntegrationSyncedLink(
                    provider: "notion", sourceId: next.id, sourceType: next.type, title: next.title, vaultId: next.vaultId, lastSyncedAt: now
                )
            }
        }
    }
}

struct NotionConnectSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    @Environment(\.dismiss) private var dismiss

    @State private var status: NotionStatus?
    @State private var loading = true
    @State private var tokenInput = ""
    @State private var query = ""
    @State private var results: [NotionSearchItem] = []
    @State private var searching = false
    @State private var links: [ExternalImporters.LinkedNotionSource] = []
    @State private var destVaultId: String? = nil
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

                if loading {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Checking Notion connection…")
                        }
                    }
                } else if status?.connected != true {
                    Section {
                        Text("Connect your Notion workspace to pull pages and databases directly into any space and keep them synced across your devices.")
                            .font(.callout)
                            .foregroundStyle(Theme.muted)
                    }
                    if status?.oauthEnabled == true {
                        Section("Sign in with Notion") {
                            HStack(spacing: 10) {
                                Button("Connect with Notion") { startOAuth() }
                                    .buttonStyle(.borderedProminent)
                                Button("I finished signing in") { Task { await reload() } }
                                    .buttonStyle(.bordered)
                            }
                        }
                    }
                    Section("Or use an internal integration token") {
                        SecureField("ntn_… or secret_…", text: $tokenInput)
                        Button("Connect with token") { connectToken() }
                            .buttonStyle(.borderedProminent)
                            .disabled(tokenInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busyId != nil)
                    }
                } else {
                    Section {
                        HStack {
                            LabeledContent("Workspace", value: status?.workspaceName ?? "Notion")
                            Spacer()
                            Button("Disconnect", role: .destructive) {
                                Task {
                                    do {
                                        try await model.api.disconnectNotion()
                                        await reload()
                                    } catch {
                                        errorMessage = error.localizedDescription
                                    }
                                }
                            }
                        }
                    }

                    if !links.isEmpty {
                        Section("Synced across your devices") {
                            ForEach(links) { link in
                                let spaceName = model.vault(link.vaultId)?.name ?? "Space"
                                HStack {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(link.title).lineLimit(1)
                                        Text("\(link.type == "database" ? "Database" : "Page") · \(spaceName)")
                                            .font(.caption)
                                            .foregroundStyle(Theme.muted)
                                    }
                                    Spacer()
                                    Button(busyId == link.id ? "Syncing…" : "Sync") {
                                        syncSource(link)
                                    }
                                    .buttonStyle(.bordered)
                                    .disabled(busyId != nil)
                                    Button("Unlink", role: .destructive) {
                                        Task {
                                            links.removeAll { $0.id == link.id }
                                            await NotionSyncEngine.writeLocalLinks(model: model, links: links)
                                            await model.api.deleteIntegrationSyncedLink(provider: "notion", sourceId: link.id)
                                        }
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }

                    Section("Pull pages & databases") {
                        Picker("Import into", selection: $destVaultId) {
                            ForEach(writableVaults) { v in
                                Text(v.name).tag(Optional(v.id))
                            }
                        }
                        HStack(spacing: 8) {
                            TextField("Search Notion…", text: $query)
                                .onSubmit { runSearch() }
                            Button(searching ? "…" : "Search") { runSearch() }
                                .buttonStyle(.bordered)
                                .disabled(searching)
                        }
                        if results.isEmpty {
                            Text("Share a page or database with your Notion integration, then search to pull it in.")
                                .font(.caption)
                                .foregroundStyle(Theme.muted)
                        } else {
                            ForEach(results.prefix(25)) { item in
                                HStack {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text("\(item.icon.map { "\($0) " } ?? "")\(item.title)").lineLimit(1)
                                        Text(item.type == "database" ? "Database" : "Page")
                                            .font(.caption)
                                            .foregroundStyle(Theme.muted)
                                    }
                                    Spacer()
                                    Button(busyId == item.id ? "Syncing…" : "Pull") {
                                        guard let vid = destVaultId else { return }
                                        let existing = links.first { $0.id == item.id }
                                        syncSource(ExternalImporters.LinkedNotionSource(
                                            id: item.id,
                                            type: item.type == "database" ? "database" : "page",
                                            title: item.title,
                                            vaultId: existing?.vaultId ?? vid,
                                            lastSyncedAt: existing?.lastSyncedAt ?? 0,
                                            updatedAt: Int64(Date().timeIntervalSince1970 * 1000)
                                        ))
                                    }
                                    .buttonStyle(.bordered)
                                    .disabled(busyId != nil || destVaultId == nil)
                                }
                            }
                        }
                    }
                }
            }
            .themedForm()
            .navigationTitle("Notion sync")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 520, minHeight: 500)
        #endif
        .task {
            if destVaultId == nil { destVaultId = writableVaults.first?.id }
            await reload()
        }
    }

    private func reload() async {
        loading = true
        errorMessage = nil
        do {
            let wasConnected = status?.connected
            let st = try await model.api.notionStatus()
            if wasConnected == false && st.connected { model.trackEvent("notion_connected") }
            status = st
            links = await NotionSyncEngine.syncLinksRegistry(model: model)
            if st.connected {
                results = (try? await model.api.searchNotion(query: query)) ?? []
            }
        } catch {
            errorMessage = error.localizedDescription
        }
        loading = false
    }

    private func startOAuth() {
        Task {
            do {
                let url = try await model.api.startNotionOAuthURL()
                openURL(url)
            } catch {
                errorMessage = error.localizedDescription
            }
        }
    }

    private func connectToken() {
        let tok = tokenInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !tok.isEmpty else { return }
        busyId = "connect"
        errorMessage = nil
        Task {
            do {
                _ = try await model.api.connectNotionToken(tok)
                tokenInput = ""
                await reload()
            } catch {
                errorMessage = error.localizedDescription
            }
            busyId = nil
        }
    }

    private func runSearch() {
        searching = true
        errorMessage = nil
        Task {
            do {
                results = try await model.api.searchNotion(query: query)
            } catch {
                errorMessage = error.localizedDescription
            }
            searching = false
        }
    }

    private func syncSource(_ source: ExternalImporters.LinkedNotionSource) {
        busyId = source.id
        errorMessage = nil
        Task {
            do {
                let (added, updated) = try await NotionSyncEngine.syncSource(model: model, source: source)
                let now = Int64(Date().timeIntervalSince1970 * 1000)
                let updatedLink = ExternalImporters.LinkedNotionSource(
                    id: source.id, type: source.type, title: source.title, vaultId: source.vaultId, lastSyncedAt: now, updatedAt: now
                )
                links.removeAll { $0.id == source.id }
                links.insert(updatedLink, at: 0)
                await NotionSyncEngine.writeLocalLinks(model: model, links: links)
                await model.api.upsertIntegrationSyncedLink(
                    provider: "notion", sourceId: updatedLink.id, sourceType: updatedLink.type,
                    title: updatedLink.title, vaultId: updatedLink.vaultId, lastSyncedAt: now
                )
                model.say("Notion synced: \(added) added, \(updated) updated")
            } catch {
                errorMessage = error.localizedDescription
            }
            busyId = nil
        }
    }
}
