import NotesKit
import SwiftUI

struct GooglePhotosPickerSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @Environment(\.openURL) private var openURL
    @Environment(\.dismiss) private var dismiss

    private enum Phase { case idle, waiting, importing, done }

    @State private var status: GooglePhotosStatus?
    @State private var loading = true
    @State private var destVaultId: String? = nil
    @State private var phase: Phase = .idle
    @State private var activeSessionId: String? = nil
    @State private var pollTask: Task<Void, Never>? = nil
    @State private var doneCount = 0
    @State private var totalCount = 0
    @State private var resultText: String? = nil
    @State private var errorMessage: String? = nil

    private var writableVaults: [Vault] {
        model.vaults.filter { !$0.isWithheld && !model.lockedVaults.contains($0.id) && $0.canPost }
    }

    var body: some View {
        NavigationStack {
            Form {
                if let errorMessage {
                    Section { Text(errorMessage).foregroundStyle(.red).font(.callout) }
                }
                if let resultText {
                    Section { Text(resultText).fontWeight(.medium) }
                }

                if loading {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Checking Google Photos…")
                        }
                    }
                } else if status?.configured != true {
                    Section {
                        Text("Google Photos isn’t set up on this server yet.")
                            .foregroundStyle(Theme.muted)
                    }
                } else if status?.connected != true {
                    Section {
                        Text("Connect Google Photos to pick photos and videos directly from your library using Google’s private Picker — this app only sees the items you select.")
                            .font(.callout)
                            .foregroundStyle(Theme.muted)
                        HStack(spacing: 10) {
                            Button("Connect Google Photos") { startConnect() }
                                .buttonStyle(.borderedProminent)
                            Button("I finished signing in") { Task { await reload() } }
                                .buttonStyle(.bordered)
                        }
                    }
                } else if phase == .waiting {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Waiting for you to finish picking photos in Google Photos…")
                        }
                        Button("Cancel") { cancelActive(); phase = .idle }
                            .buttonStyle(.bordered)
                    }
                } else if phase == .importing {
                    Section {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Importing \(doneCount) of \(totalCount) from Google Photos…")
                            ProgressView(value: totalCount > 0 ? Double(doneCount) / Double(totalCount) : 0)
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
                                        try await model.api.disconnectGooglePhotos()
                                        await reload()
                                    } catch {
                                        errorMessage = error.localizedDescription
                                    }
                                }
                            }
                        }
                    }
                    Section("Destination space") {
                        Picker("Import into", selection: $destVaultId) {
                            ForEach(writableVaults) { v in
                                Text(v.name).tag(Optional(v.id))
                            }
                        }
                        HStack(spacing: 10) {
                            Button("Pick from Google Photos") { startPicking() }
                                .buttonStyle(.borderedProminent)
                                .disabled(destVaultId == nil)
                            if phase == .done, let vid = destVaultId {
                                Button("Open space") {
                                    window.page = .journal(StreamFilter(vaultId: vid))
                                    dismiss()
                                }
                                .buttonStyle(.bordered)
                            }
                        }
                    }
                }
            }
            .themedForm()
            .navigationTitle("Google Photos")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { cancelActive(); dismiss() }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 480, minHeight: 380)
        #endif
        .onDisappear { cancelActive() }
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
            let next = try await model.api.googlePhotosStatus()
            if wasConnected == false && next.connected { model.trackEvent("google_photos_connected") }
            status = next
        } catch {
            errorMessage = error.localizedDescription
        }
        loading = false
    }

    private func cancelActive() {
        pollTask?.cancel()
        pollTask = nil
        if let sid = activeSessionId {
            activeSessionId = nil
            let api = model.api
            Task { await api.closeGooglePhotosSession(sessionId: sid) }
        }
    }

    private func startConnect() {
        Task {
            do {
                let url = try await model.api.startGooglePhotosConnectURL()
                openURL(url)
            } catch {
                errorMessage = error.localizedDescription
            }
        }
    }

    private func startPicking() {
        guard let vaultId = destVaultId ?? writableVaults.first?.id else {
            errorMessage = "Unlock a space first."
            return
        }
        cancelActive()
        errorMessage = nil
        resultText = nil
        phase = .waiting
        pollTask = Task {
            var sessionId: String? = nil
            defer {
                if let sid = sessionId {
                    let api = model.api
                    Task { await api.closeGooglePhotosSession(sessionId: sid) }
                }
                activeSessionId = nil
            }
            do {
                let session = try await model.api.createGooglePhotosSession()
                sessionId = session.id
                activeSessionId = session.id
                if let url = URL(string: session.pickerUri) { openURL(url) }

                let intervalMs = min(max(session.pollingIntervalMs ?? 3000, 2000), 10000)
                var allItems: [GooglePickedMediaItem] = []
                for _ in 0..<200 {
                    try await Task.sleep(for: .milliseconds(Int(intervalMs)))
                    let poll = try await model.api.pollGooglePhotosSession(sessionId: session.id)
                    if !poll.ready { continue }
                    allItems.append(contentsOf: poll.items ?? [])
                    var token = poll.nextPageToken
                    while let tok = token, !tok.isEmpty {
                        let page = try await model.api.pollGooglePhotosSession(sessionId: session.id, pageToken: tok)
                        allItems.append(contentsOf: page.items ?? [])
                        token = page.nextPageToken
                    }
                    break
                }

                if allItems.isEmpty {
                    phase = .idle
                    resultText = "No photos or videos were picked."
                    return
                }

                phase = .importing
                totalCount = allItems.count
                doneCount = 0
                let meAuthor = model.account.map { CardAuthor(id: $0.id, name: $0.name, picture: $0.picture) }
                let iso1 = ISO8601DateFormatter()
                iso1.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
                let iso2 = ISO8601DateFormatter()
                iso2.formatOptions = [.withInternetDateTime]
                var added = 0
                var skipped = 0

                for item in allItems {
                    if Task.isCancelled { break }
                    let cid = ExternalImporters.googlePhotoCardId(vaultId: vaultId, itemId: item.id)
                    if (try? await model.repo.isKept(cid)) == true {
                        skipped += 1; doneCount += 1; continue
                    }
                    let typeStr = item.type ?? "PHOTO"
                    guard let raw = await model.api.downloadGooglePickedMedia(baseUrl: item.baseUrl, type: typeStr), !raw.isEmpty else {
                        doneCount += 1; continue
                    }
                    let attId = ExternalImporters.googlePhotoAttachmentId(vaultId: vaultId, itemId: item.id)
                    let isVideo = typeStr.uppercased() == "VIDEO" || (item.mimeType?.lowercased().hasPrefix("video/") == true)
                    let fname = (item.filename?.isEmpty == false) ? item.filename! : (isVideo ? "video.mp4" : "photo.jpg")
                    let mime = (item.mimeType?.isEmpty == false) ? item.mimeType! : (isVideo ? "video/mp4" : "image/jpeg")

                    let node: JSONValue? = if isVideo {
                        try? await Attachments.shared.addVideo(raw, name: fname, mime: mime, vaultId: vaultId, model: model, id: attId)
                    } else {
                        try? await Attachments.shared.addPhoto(raw, vaultId: vaultId, model: model, id: attId, fileName: fname)
                    }
                    if let node {
                        let doc: JSONValue = ["type": "doc", "content": .array([node])]
                        let createdAt: Int64? = item.createTime.flatMap { s in
                            (iso1.date(from: s) ?? iso2.date(from: s)).map { Int64(($0.timeIntervalSince1970 * 1000).rounded()) }
                        }
                        var extra: [String: JSONValue] = ["media": .string(isVideo ? "video" : "photo")]
                        if let meAuthor { extra["author"] = meAuthor.json }
                        _ = try await model.repo.createNote(id: cid, title: "", content: doc, tags: [], vaultId: vaultId, createdAt: createdAt, extra: extra, undoable: false, notify: false)
                        added += 1
                    }
                    doneCount += 1
                    if added > 0 && added % 10 == 0 {
                        await Attachments.shared.upload(model: model)
                    }
                }

                await model.refresh()
                Task { await Attachments.shared.upload(model: model) }
                model.sync?.schedule(after: 0)
                var msg = "Imported \(added) \(added == 1 ? "item" : "items") from Google Photos"
                if skipped > 0 { msg += " · \(skipped) already here" }
                resultText = msg
                phase = .done
                model.say(msg)
            } catch is CancellationError {
                return
            } catch {
                errorMessage = error.localizedDescription
                phase = .idle
            }
        }
    }
}
