import NotesKit
import SwiftUI

/// An entry's versions from the server's history, as the web app's history page: each with when it was saved and by
/// whom, shown when picked, and restored with one press. Needs a connection.
struct EntryHistory: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    #endif
    let id: String
    @State private var versions: [VersionInfo] = []
    @State private var picked: VersionInfo.ID?
    @State private var shown: Card?
    @State private var cache: [Int64: Card] = [:]
    @State private var failed = false
    @State private var versionFailed = false

    private var compact: Bool {
        #if os(iOS)
        sizeClass == .compact
        #else
        false
        #endif
    }

    var body: some View {
        Group {
            if compact {
                VStack(spacing: 0) {
                    if !versions.isEmpty {
                        compactVersionStrip
                        Divider()
                    }
                    versionDetail
                }
                .background(Theme.bg)
            } else {
                HStack(spacing: 0) {
                    List(versions, selection: $picked) { v in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(Date(ms: v.saved_at).formatted(date: .abbreviated, time: .shortened))
                            let by = Self.authorLine(v)
                            if !by.isEmpty {
                                Text(by).font(.caption).foregroundStyle(Theme.muted)
                            }
                        }
                        .tag(v.id)
                    }
                    .frame(minWidth: 200, maxWidth: 260)
                    Divider()
                    versionDetail
                }
            }
        }
        .inlineNavigationTitle("History")
        .task { await load() }
        .task(id: picked) {
            guard let picked else { return }
            await show(picked)
        }
    }

    private var compactVersionStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(versions) { v in
                    let active = picked == v.id
                    Button { picked = v.id } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(Date(ms: v.saved_at).formatted(date: .abbreviated, time: .shortened))
                                .font(.caption.weight(active ? .semibold : .regular))
                            let by = Self.authorLine(v)
                            if !by.isEmpty {
                                Text(by).font(.caption2).foregroundStyle(Theme.muted)
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(RoundedRectangle(cornerRadius: 8).fill(active ? Theme.accentSoft : Theme.surface))
                        .overlay(RoundedRectangle(cornerRadius: 8).stroke(active ? Theme.accent : Theme.line))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
        }
    }

    private var emptyStateMessage: String {
        if failed { return "History needs a connection." }
        if versionFailed { return "Couldn't load this version." }
        if versions.isEmpty { return "No versions yet." }
        return "Loading version…"
    }

    private static func authorLine(_ version: VersionInfo) -> String {
        [version.author, version.via.map { "with \($0)" }].compactMap { $0 }.joined(separator: " ")
    }

    private var versionDetail: some View {
        ScrollView {
            if let shown {
                VStack(alignment: .leading, spacing: 8) {
                    if !shown.title.isEmpty { Text(shown.title).font(.title3.weight(.semibold)) }
                    ForEach(Array(Doc.previewLines(shown.content, titleOf: model.index.titleOf, full: true).enumerated()), id: \.offset) { Text($0.element) }
                    if let card = model.card(id), model.canEdit(card) {
                        Button("Restore this version") { restore(shown) }.buttonStyle(.borderedProminent).padding(.top, 8)
                    }
                }
                .padding()
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                Text(emptyStateMessage)
                    .foregroundStyle(Theme.muted).padding()
            }
        }
    }

    private func load() async {
        do {
            let loaded = try await model.api.versions(id).sorted { $0.saved_at > $1.saved_at }
            versions = loaded
            if picked == nil, let first = loaded.first {
                picked = first.id
            }
        } catch {
            failed = true
        }
    }

    private func show(_ versionId: Int64) async {
        versionFailed = false
        if let cached = cache[versionId] {
            shown = cached
            return
        }
        guard let card = model.card(id), let v = try? await model.api.version(id, versionId),
            let payload = model.repo.openPayload(v.payload, id: id, vaultId: card.vaultId)
        else {
            guard !Task.isCancelled, picked == versionId else { return }
            shown = nil
            versionFailed = true
            return
        }
        guard !Task.isCancelled, picked == versionId else { return }
        let decoded = Card(id: id, vaultId: card.vaultId, updatedAt: v.saved_at, deleted: false, seq: 0, payload: payload)
        cache[versionId] = decoded
        shown = decoded
    }

    private func restore(_ version: Card) {
        let fields = version.restoreFields()
        let restoredType = version.type
        let id = id
        let api = model.api
        model.perform { repo in
            try await repo.update(id) { card in
                for (key, value) in fields {
                    if value.isNull && !(restoredType == .todo && (key == "due" || key == "completedAt")) {
                        card.payload.removeValue(forKey: key)
                    } else {
                        card.payload[key] = value
                    }
                }
            }
        }
        // Seal previous server versions outside inflightWrites so lockAll() never stalls on network I/O.
        Task { try? await api.sealVersions(id) }
        model.say("Restored", undoable: true)
        dismiss()
    }
}
