import SwiftUI

/// The keyboard shortcuts, as the web app's `?` list.
struct ShortcutsSheet: View {
    @Environment(\.dismiss) private var dismiss

    static let groups: [(String, [(String, String)])] = [
        ("Anywhere", [("⌘K", "Commands and search"), ("⌘N", "Write a new note"), ("⌘\\", "Hide or show the sidebar"), ("⇧⌘L", "Lock private spaces"), ("⌘Z  ⇧⌘Z", "Undo or redo the last change"), ("/", "Search the journal in place"), ("!", "Report a problem or suggest something"), ("?", "These shortcuts")]),
        ("Journal", [
            ("Double-click", "Open an entry to edit it, or double-click empty row space to select"), ("⌘-click", "Pick or unpick it"), ("↑ ↓", "Move between entries"), ("Home End", "First or last entry"),
            ("⇧↑ ⇧↓", "Pick while moving"), ("Space", "Pick or unpick the entry the keys are on"), ("Return", "Edit it"), ("⌘A", "Pick every entry shown"),
            ("⌘C ⌘X", "Copy or cut the picked entries"), ("Delete", "Move the picked entries to the Trash"), ("Esc", "Stop picking, then leave the entry"),
        ]),
        ("Writing box", [
            ("Return", "Save"), ("⇧Return", "New line"), ("[] or TODO", "Start a todo"), ("#", "Tag"), ("@", "Due date, time (@3pm) or repeat (@weekly)"),
            ("#diary", "File it in the Diary"),
        ]),
        ("An open entry", [("⌘E", "Inline code or code block"), ("⇧⌘H", "Hide the picked words"), ("/", "Insert heading, list, code, photo or link"), ("Esc", "Close it")]),
        ("Photos full screen", [("← →", "Previous or next photo"), ("Esc", "Close it")]),
    ]

    var body: some View {
        NavigationStack {
            List {
                ForEach(Self.groups, id: \.0) { title, keys in
                    Section(title) {
                        ForEach(keys, id: \.0) { key, what in
                            HStack {
                                Text(key).font(.callout.monospaced()).frame(minWidth: 110, alignment: .leading)
                                Text(what).foregroundStyle(Theme.muted)
                            }
                        }
                    }
                }
            }
            .navigationTitle("Keyboard shortcuts")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        #if os(macOS)
        .frame(minWidth: 480, minHeight: 520)
        #endif
    }
}
