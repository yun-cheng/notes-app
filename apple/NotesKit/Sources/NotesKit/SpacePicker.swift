import Foundation

/// Picking one space among many, to forward or save an entry to, as the web's `SpacePickerDialog.tsx`.
public enum SpacePicker {
    public struct Tab: Sendable, Equatable, Identifiable {
        public let id: String
        public let label: String
        public let count: Int
    }

    /// All, then only what narrows it: Shared and Personal where there are both, and the folders holding any of them.
    public static func tabs(_ spaces: [Vault], _ folders: [ChatFolder]) -> [Tab] {
        let counted = FolderTab.tabs(spaces, folders).filter { $0.id != FolderTab.feeds }.map {
            Tab(id: $0.id, label: $0.label, count: FolderTab.spaces(in: $0.id, spaces, folders).count)
        }
        let kinds = [FolderTab.shared, FolderTab.personal]
        let bothKinds = counted.filter { kinds.contains($0.id) && $0.count > 0 }.count == 2
        return counted.filter { $0.id == FolderTab.all || (kinds.contains($0.id) ? bothKinds : $0.count > 0) }
    }

    /// The spaces in a folder whose names hold the words, the latest pinned first and the rest in the order given.
    public static func shown(_ spaces: [Vault], in folder: String, _ folders: [ChatFolder], query: String) -> [Vault] {
        let words = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let found = FolderTab.spaces(in: folder, spaces, folders).filter { words.isEmpty || $0.name.lowercased().contains(words) }
        // `sort` doesn't promise to keep the order of equals.
        return found.enumerated().sorted { a, b in
            let (x, y) = (a.element.pinned_at ?? 0, b.element.pinned_at ?? 0)
            return x == y ? a.offset < b.offset : x > y
        }.map(\.element)
    }

    /// The line under a space's name.
    public static func about(_ space: Vault) -> String {
        let members = space.members ?? 1
        return [
            (space.pinned_at ?? 0) > 0 ? "Pinned" : nil,
            members > 1 ? "Shared · \(members) members" : "Personal",
            space.isEncrypted ? "Encrypted" : nil,
        ].compactMap { $0 }.joined(separator: " · ")
    }
}
