import NotesKit
import SwiftUI

/// Expandable per-app AI activity list under Settings -> Privacy and security -> AI apps,
/// with lazy loading and inline one-click Undo for card edits and settings changes.
/// Mirrors `src/ui/AiActivityFeed.tsx`.
struct AiActivityFeedView: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let appName: String
    let onCounts: ([String: Int]) -> Void

    @State private var items: [AiActivityItem]?
    @State private var decoded: [String: Change] = [:]
    @State private var failed = false
    @State private var round = 0
    @State private var busyId: String?
    @State private var undoneIds: Set<String> = []

    private func isHiddenLockedVault(_ vaultId: String?) -> Bool {
        guard let vid = vaultId, let v = model.vault(vid) else { return false }
        return v.hidden && model.lockedVaults.contains(vid)
    }

    var body: some View {
        let visibleItems = items?.filter { item in
            switch item {
            case .card(let c): !isHiddenLockedVault(c.vault_id)
            case .setting(let s): !isHiddenLockedVault(s.change.vault_id)
            }
        }
        VStack(alignment: .leading, spacing: 6) {
            if failed {
                Text("Couldn't load activity. Check your connection.")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
            } else if let visibleItems {
                if visibleItems.isEmpty {
                    Text("No recent changes from \(appName).")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                } else {
                    ForEach(visibleItems) { item in
                        switch item {
                        case .card(let cardItem):
                            cardRow(cardItem)
                        case .setting(let settingItem):
                            settingRow(settingItem)
                        }
                    }
                }
            } else {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.small)
                    Text("Loading activity…").font(.caption).foregroundStyle(Theme.muted)
                }
            }
        }
        .padding(.leading, 8)
        .padding(.vertical, 4)
        .overlay(alignment: .leading) {
            RoundedRectangle(cornerRadius: 1).fill(Theme.line).frame(width: 2)
        }
        .task(id: "\(appName):\(round)") {
            await load()
        }
    }

    private func isUndoable(_ change: Change?, on card: Card?) -> Bool {
        guard let change, let card else { return false }
        return Changes.canUndo(change, card)
    }

    /// "Space · date and time" under an activity row.
    private func metaText(spaceName: String?, at: Int64) -> String {
        let timeText = Date(ms: at).formatted(date: .abbreviated, time: .shortened)
        return [spaceName, timeText].compactMap { $0 }.joined(separator: " · ")
    }

    private func displaySpaceName(vaultId: String?, fallback: String?, locked: Bool) -> String? {
        if let vaultId, let vault = model.vault(vaultId) {
            return vault.resolveLockedDisplay(locked: locked || model.lockedVaults.contains(vaultId)).name
        }
        return fallback
    }

    @ViewBuilder
    private func cardRow(_ item: AiCardActivityItem) -> some View {
        let isLocked = item.locked || model.lockedVaults.contains(item.vault_id)
        let vault = model.vault(item.vault_id)
        let display = vault?.resolveLockedDisplay(locked: isLocked)
        let undone = undoneIds.contains(item.id)
        let liveCard = model.card(item.card_id)
        let change = decoded[item.id]
        let canUndo = !isLocked && !undone && isUndoable(change, on: liveCard)
        let nonEmptyTitle = item.title.flatMap { $0.isEmpty ? nil : $0 }
        let titleText = isLocked ? (display?.isDisguised == true ? (display?.preview ?? "Activity") : "Private space") : (nonEmptyTitle ?? "Untitled")
        let meta = metaText(spaceName: displaySpaceName(vaultId: item.vault_id, fallback: item.vault_name, locked: isLocked), at: item.at)

        HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                    Text(item.action.label)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.accent)
                    if !isLocked, liveCard != nil {
                        Button(titleText) { window.openEntry = item.card_id }
                            .buttonStyle(.plain)
                            .font(.caption)
                            .foregroundStyle(Theme.text)
                            .lineLimit(1)
                    } else {
                        Text(titleText)
                            .font(.caption)
                            .foregroundStyle(isLocked ? Theme.muted : Theme.text)
                            .lineLimit(1)
                    }
                }
                Text(meta)
                    .font(.caption2)
                    .foregroundStyle(Theme.muted)
            }
            Spacer(minLength: 4)
            if undone {
                Text("Undone").font(.caption2).foregroundStyle(Theme.muted)
            } else if canUndo, let change {
                Button("Undo") {
                    Task { await undoCard(item, change: change) }
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
                .disabled(busyId != nil)
            }
        }
        .padding(.vertical, 3)
    }

    @ViewBuilder
    private func settingRow(_ item: AiSettingActivityItem) -> some View {
        let isLocked = item.change.vault_id.map { model.lockedVaults.contains($0) } == true
        let desc = SettingsChanges.describe(item.change, locked: isLocked)
        let undone = undoneIds.contains(item.id)
        let canUndo = !isLocked && !undone && item.is_latest == true && SettingsChanges.revertible.contains(item.change.field)
        let meta = metaText(spaceName: displaySpaceName(vaultId: item.change.vault_id, fallback: item.change.vault_name, locked: isLocked), at: item.at)

        HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                settingSummary(desc)
                    .font(.caption)
                    .foregroundStyle(Theme.text)
                    .lineLimit(2)
                Text(meta)
                    .font(.caption2)
                    .foregroundStyle(Theme.muted)
            }
            Spacer(minLength: 4)
            if undone {
                Text("Undone").font(.caption2).foregroundStyle(Theme.muted)
            } else if canUndo {
                Button("Undo") {
                    Task { await undoSetting(item) }
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
                .disabled(busyId != nil)
            }
        }
        .padding(.vertical, 3)
    }

    private func settingSummary(_ desc: SettingsChanges.Description) -> Text {
        if let from = desc.from, let to = desc.to {
            return Text("\(desc.what): ") + Text(from).strikethrough() + Text(" → \(to)")
        }
        if let to = desc.to { return Text("\(desc.what): \(to)") }
        if let from = desc.from { return Text("\(desc.what): \(from)") }
        return Text(desc.what)
    }

    private func load() async {
        // Sync first so inline Undo matches the latest local card state.
        await model.sync?.sync()
        do {
            let res = try await model.api.aiActivity(app: appName, limit: 20)
            items = res.items
            failed = false
            onCounts(res.counts_7d)
            let repo = model.repo
            let cardItems = res.items.compactMap { item -> AiCardActivityItem? in
                if case .card(let c) = item, !c.locked, c.undo != nil { return c }
                return nil
            }
            decoded = await Task.detached {
                var map: [String: Change] = [:]
                for c in cardItems {
                    if let recent = c.toRecentVersion(), let ch = repo.syncedChange(recent) {
                        map[c.id] = ch
                    }
                }
                return map
            }.value
        } catch {
            failed = true
        }
    }

    private func undoCard(_ item: AiCardActivityItem, change: Change) async {
        busyId = item.id
        defer { busyId = nil }
        do {
            let ok = try await model.repo.takeBack(change)
            if !ok {
                model.say("That change can't be undone any more: the entry was changed again.")
                round += 1
                return
            }
            undoneIds.insert(item.id)
            await model.caughtUp()
            model.toast = Toast(
                message: "Undid \(item.action.label.lowercased()) by \(item.via)",
                undo: false,
                action: .init(name: "Redo") { [model] in
                    undoneIds.remove(item.id)
                    Task {
                        _ = try? await model.repo.undo()
                        await model.caughtUp()
                        await model.sync?.sync()
                        round += 1
                    }
                }
            )
            await model.sync?.sync()
            round += 1
        } catch {
            model.say("Couldn't undo that change.")
        }
    }

    private func undoSetting(_ item: AiSettingActivityItem) async {
        busyId = item.id
        defer { busyId = nil }
        do {
            try await model.revertSettingsChange(item.change)
            undoneIds.insert(item.id)
            model.say("Changed back")
            round += 1
        } catch {
            model.say("That couldn't be changed back here. Change it in the settings it belongs to.")
        }
    }
}
