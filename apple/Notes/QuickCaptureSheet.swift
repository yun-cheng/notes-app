import AppIntents
import NotesKit
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Payload handed to Quick Capture from `notesapp://capture?...`, macOS MenuBarExtra, or Apple Shortcuts / Siri.
struct QuickCapturePayload: Identifiable, Sendable, Equatable {
    let id: UUID
    var title: String
    var text: String
    var url: String
    var vault: String?
    var todo: Bool

    init(
        id: UUID = UUID(),
        title: String? = nil,
        text: String? = nil,
        url: String? = nil,
        vault: String? = nil,
        todo: Bool = false
    ) {
        self.id = id
        self.title = title ?? ""
        self.text = text ?? ""
        self.url = url ?? ""
        self.vault = vault
        self.todo = todo
    }
}

/// Core Quick Capture form shared by `QuickCaptureSheet` (deep links / Settings) and the macOS menu-bar popover.
struct QuickCaptureView: View {
    @Environment(AppModel.self) private var model

    let payload: QuickCapturePayload
    let compact: Bool
    let onDismiss: (@MainActor () -> Void)?

    @State private var isTodo: Bool
    @State private var destVaultId: String? = nil
    @State private var title: String
    @State private var urlText: String
    @State private var bodyText: String
    @State private var tagText = ""
    @State private var dueDate = Date()
    @State private var hasDue = false
    @State private var clipping = false
    @State private var saving = false
    @State private var errorMessage: String?
    @State private var savedBanner: String?

    init(payload: QuickCapturePayload = QuickCapturePayload(), compact: Bool = false, onDismiss: (@MainActor () -> Void)? = nil) {
        self.payload = payload
        self.compact = compact
        self.onDismiss = onDismiss
        _isTodo = State(initialValue: payload.todo)
        _title = State(initialValue: payload.title)
        _urlText = State(initialValue: payload.url)
        _bodyText = State(initialValue: payload.text)
    }

    private var writableVaults: [Vault] {
        model.shownVaults.filter { !$0.isWithheld && !model.lockedVaults.contains($0.id) && $0.canPost }
    }

    var body: some View {
        Group {
            if model.phase != .signedIn {
                VStack(spacing: 10) {
                    Text("Sign in to Notes first to use Quick Capture.")
                        .font(.callout)
                        .foregroundStyle(Theme.muted)
                        .multilineTextAlignment(.center)
                }
                .padding(24)
            } else {
                Form {
                    if let errorMessage {
                        Section { Text(errorMessage).foregroundStyle(.red).font(.callout) }
                    }
                    if let savedBanner {
                        Section { Text(savedBanner).foregroundStyle(.green).font(.callout) }
                    }

                    Section {
                        Picker("Kind", selection: $isTodo) {
                            Text("Note").tag(false)
                            Text("Todo").tag(true)
                        }
                        .pickerStyle(.segmented)
                        .segmentedAccentTint()

                        Picker("Space", selection: $destVaultId) {
                            ForEach(writableVaults) { v in
                                Text(v.name).tag(Optional(v.id))
                            }
                        }
                    }

                    Section {
                        TextField("Title (optional)", text: $title)
                        HStack(spacing: 8) {
                            TextField("Link URL (optional)", text: $urlText)
                            let trimmedUrl = urlText.trimmingCharacters(in: .whitespacesAndNewlines)
                            if trimmedUrl.lowercased().hasPrefix("http://") || trimmedUrl.lowercased().hasPrefix("https://") {
                                Button(clipping ? "Clipping…" : "Clip") {
                                    clipArticle(trimmedUrl)
                                }
                                .buttonStyle(.bordered)
                                .disabled(clipping || saving)
                            }
                        }
                        if isTodo {
                            Toggle("Due date", isOn: $hasDue)
                            if hasDue {
                                DatePicker("Due", selection: $dueDate, displayedComponents: .date)
                            }
                        }
                    }

                    Section("Notes (Markdown)") {
                        TextEditor(text: $bodyText)
                            .frame(minHeight: compact ? 90 : 140)
                        TextField("Tags (comma-separated, optional)", text: $tagText)
                    }

                    Section {
                        HStack(spacing: 10) {
                            Button(saving ? "Saving…" : "Save to Notes") { saveEntry() }
                                .prominentOnAccent()
                                .keyboardShortcut(.return, modifiers: [.command])
                                .disabled(saving || clipping || destVaultId == nil)

                            Button("Paste clipboard") { pasteClipboard() }
                                .buttonStyle(.bordered)
                                .disabled(saving || clipping)
                        }
                    }
                }
                .themedForm()
            }
        }
        .onAppear {
            resolveInitialVault()
        }
        .onChange(of: model.accountId) { _, _ in
            title = ""
            urlText = ""
            bodyText = ""
            tagText = ""
            destVaultId = nil
            errorMessage = nil
            savedBanner = nil
            resolveInitialVault()
        }
        .onChange(of: writableVaults.map(\.id)) { _, ids in
            if let cur = destVaultId, !ids.contains(cur) {
                if model.lockedVaults.contains(cur) {
                    // Never silently retarget a draft written for a locked/E2EE space into an unencrypted space.
                    destVaultId = nil
                    errorMessage = "The selected space was locked. Pick a space before saving."
                } else {
                    destVaultId = ids.first
                }
            } else if destVaultId == nil {
                resolveInitialVault()
            }
        }
    }

    private func resolveInitialVault() {
        if let wanted = payload.vault?.trimmingCharacters(in: .whitespacesAndNewlines), !wanted.isEmpty {
            if let match = writableVaults.first(where: { $0.id == wanted || $0.name.localizedCaseInsensitiveCompare(wanted) == .orderedSame }) {
                destVaultId = match.id
                return
            }
        }
        if destVaultId == nil { destVaultId = writableVaults.first?.id }
    }

    private func pasteClipboard() {
        let clip: String?
        #if os(macOS)
        clip = NSPasteboard.general.string(forType: .string)
        #else
        clip = UIPasteboard.general.string
        #endif
        guard let raw = clip?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return }
        if (raw.lowercased().hasPrefix("http://") || raw.lowercased().hasPrefix("https://")), !raw.contains(" "), urlText.isEmpty {
            urlText = raw
        } else {
            bodyText = bodyText.isEmpty ? raw : "\(bodyText)\n\n\(raw)"
        }
    }

    private func clipArticle(_ cleanUrl: String) {
        clipping = true
        errorMessage = nil
        Task {
            do {
                let clipped = try await model.api.clipWebUrl(url: cleanUrl)
                if title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, let t = clipped.title, !t.isEmpty {
                    title = t
                }
                if !clipped.markdown.isEmpty {
                    bodyText = bodyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        ? clipped.markdown
                        : "\(bodyText.trimmingCharacters(in: .whitespacesAndNewlines))\n\n\(clipped.markdown)"
                }
            } catch {
                errorMessage = error.localizedDescription
            }
            clipping = false
        }
    }

    private func saveEntry() {
        guard !model.viewOnly else {
            errorMessage = "This device is in view-only mode."
            return
        }
        guard let vid = destVaultId, let vault = writableVaults.first(where: { $0.id == vid }) else {
            errorMessage = "Unlock or pick a destination space first."
            return
        }
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanUrl = urlText.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanBody = bodyText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTitle.isEmpty || !cleanUrl.isEmpty || !cleanBody.isEmpty else {
            errorMessage = "Add a title, link, or note before saving."
            return
        }

        saving = true
        errorMessage = nil
        savedBanner = nil
        Task {
            do {
                let tagNames = tagText
                    .split(separator: ",")
                    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "#")) }
                    .filter { !$0.isEmpty }
                var cache: [String: String] = [:]
                let tagIds = await resolveImportTagIds(model: model, vaultId: vid, names: tagNames, cache: &cache, group: nil, undoable: true)
                var parts: [String] = []
                if !cleanUrl.isEmpty && !cleanBody.contains(cleanUrl) { parts.append(cleanUrl) }
                if !cleanBody.isEmpty { parts.append(cleanBody) }
                let doc = MarkdownImport.doc(parts.joined(separator: "\n\n"))
                var extra: [String: JSONValue] = [:]
                if let author = model.author(forVault: vid) { extra["author"] = author.json }

                if isTodo {
                    let dueStr = hasDue ? DateKey.of(dueDate) : nil
                    _ = try await model.repo.createTodo(
                        title: cleanTitle.isEmpty ? (cleanUrl.isEmpty ? "Quick todo" : cleanUrl) : cleanTitle,
                        due: dueStr,
                        content: doc,
                        tags: tagIds,
                        vaultId: vid,
                        done: false,
                        extra: extra
                    )
                } else {
                    _ = try await model.repo.createNote(
                        title: cleanTitle,
                        content: doc,
                        tags: tagIds,
                        vaultId: vid,
                        extra: extra
                    )
                }
                await model.refresh()
                model.sync?.schedule(after: 0)
                model.say("Saved to \(vault.name)")
                if let onDismiss {
                    onDismiss()
                } else {
                    // Menu-bar popover stays lightweight and clears for the next capture.
                    title = ""
                    urlText = ""
                    bodyText = ""
                    tagText = ""
                    hasDue = false
                    savedBanner = "Saved to \(vault.name)"
                }
            } catch {
                errorMessage = error.localizedDescription
            }
            saving = false
        }
    }
}

struct QuickCaptureSheet: View {
    @Environment(\.dismiss) private var dismiss
    let payload: QuickCapturePayload

    var body: some View {
        NavigationStack {
            QuickCaptureView(payload: payload, compact: false) {
                dismiss()
            }
            .navigationTitle("Quick Capture")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 480, minHeight: 460)
        #endif
    }
}

// MARK: - Apple Shortcuts, Siri, and iOS/macOS Share Sheet via AppIntents

/// Native AppIntent exposing "Save to Notes" in Apple Shortcuts, Siri, Spotlight, and the iOS Share Sheet
/// without requiring a separate provisioning profile or App Group extension.
struct SaveToNotesIntent: AppIntent {
    static let title: LocalizedStringResource = "Save to Notes"
    static let description: IntentDescription? = IntentDescription("Saves a note, link, or todo directly into your Notes app.")

    @Parameter(title: "Text")
    var text: String?

    @Parameter(title: "URL")
    var url: URL?

    @Parameter(title: "Title")
    var noteTitle: String?

    @Parameter(title: "Space Name")
    var spaceName: String?

    @Parameter(title: "Save as Todo", default: false)
    var asTodo: Bool

    @MainActor
    func perform() async throws -> some IntentResult & ProvidesDialog {
        guard let model = AppModel.sharedCaptureModel else {
            return .result(dialog: "Open Notes and sign in first.")
        }
        // Wait briefly for cold-launch session & vault load when invoked from Siri / Shortcuts in the background.
        var attempts = 0
        while (model.phase == .loading || (model.phase == .signedIn && !model.loaded)) && attempts < 50 {
            try? await Task.sleep(for: .milliseconds(100))
            attempts += 1
        }
        guard model.phase == .signedIn, model.loaded else {
            return .result(dialog: "Open Notes and sign in first.")
        }
        guard !model.viewOnly else {
            return .result(dialog: "Notes is in view-only mode on this device.")
        }
        let writable = model.vaults.filter { !$0.isWithheld && !model.lockedVaults.contains($0.id) && $0.canPost }
        let target: Vault? = {
            if let wanted = spaceName?.trimmingCharacters(in: .whitespacesAndNewlines), !wanted.isEmpty {
                return writable.first(where: { $0.name.localizedCaseInsensitiveCompare(wanted) == .orderedSame || $0.id == wanted })
            }
            return writable.first
        }()
        guard let vault = target else {
            return .result(dialog: "Unlock a writable space in Notes first.")
        }

        let cleanTitle = (noteTitle ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanUrl = url?.absoluteString.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let cleanText = (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTitle.isEmpty || !cleanUrl.isEmpty || !cleanText.isEmpty else {
            return .result(dialog: "Provide some text, a title, or a link to save.")
        }

        var parts: [String] = []
        if !cleanUrl.isEmpty && !cleanText.contains(cleanUrl) { parts.append(cleanUrl) }
        if !cleanText.isEmpty { parts.append(cleanText) }
        let doc = MarkdownImport.doc(parts.joined(separator: "\n\n"))
        var extra: [String: JSONValue] = [:]
        if let author = model.author(forVault: vault.id) { extra["author"] = author.json }

        if asTodo {
            _ = try await model.repo.createTodo(
                title: cleanTitle.isEmpty ? (cleanUrl.isEmpty ? "Quick todo" : cleanUrl) : cleanTitle,
                content: doc,
                vaultId: vault.id,
                done: false,
                extra: extra
            )
        } else {
            _ = try await model.repo.createNote(
                title: cleanTitle,
                content: doc,
                vaultId: vault.id,
                extra: extra
            )
        }
        await model.refresh()
        await model.sync?.sync()
        return .result(dialog: "Saved to \(vault.name).")
    }
}

struct NotesAppShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: SaveToNotesIntent(),
            phrases: [
                "Save to \(.applicationName)",
                "Quick note in \(.applicationName)",
            ],
            shortTitle: "Save to Notes",
            systemImageName: "square.and.pencil"
        )
    }
}
