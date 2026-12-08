import Foundation

/// Todos in the journal's writing box, as the web's box has checkboxes: a line starting with ☐ (or ☑, done) is a todo,
/// as in the entry editor's text. `[] ` or `TODO ` typed at the start of a line becomes one, Return goes on to the next,
/// and Return or Backspace on an empty one takes it away.
public enum TodoLines {
    public static let box = "☐ "
    private static func boxed(_ line: some StringProtocol) -> Bool { line.hasPrefix("☐ ") || line.hasPrefix("☑ ") }

    /// Whether there's nothing in it but empty boxes.
    public static func isBlank(_ text: String) -> Bool {
        lines(text).allSatisfy { (boxed($0) ? $0.dropFirst(2) : $0[...]).allSatisfy(\.isWhitespace) }
    }

    /// Whether the line at a place in the text is a todo.
    public static func isTodo(_ text: String, at: String.Index) -> Bool { boxed(text[lineStart(text, at)...]) }

    /// Makes the line at a place in the text a todo, or no longer one.
    public static func toggled(_ text: String, at: String.Index) -> String {
        let start = lineStart(text, at)
        let rest = text[start...]
        return String(text[..<start]) + (boxed(rest) ? String(rest.dropFirst(2)) : box + rest)
    }

    /// The text with one key's change to it carried on, or nil when there's nothing to add. What follows the cursor is
    /// left as it was. Only for a key: pasted text stays as pasted.
    public static func typed(from old: String, to new: String) -> String? {
        let o = Array(old), n = Array(new)
        guard abs(n.count - o.count) == 1 else { return nil }
        var at = 0
        while at < min(o.count, n.count), o[at] == n[at] { at += 1 }
        guard n.count > o.count ? Array(n[(at + 1)...]) == Array(o[at...]) : Array(o[(at + 1)...]) == Array(n[at...]) else { return nil }
        let start = (n[..<at].lastIndex(of: "\n") ?? -1) + 1
        let line = String(n[start..<at])
        func with(_ head: String, after: Int) -> String { String(n[..<start]) + head + String(n[after...]) }
        if n.count < o.count {
            // The box's space gone: the box goes with it.
            return o[at] == " " && (line == "☐" || line == "☑") ? with("", after: at) : nil
        }
        if n[at] == " " {
            switch line {
            case "[]", "[ ]", "TODO": return with(box, after: at + 1)
            case "[x]", "[X]": return with("☑ ", after: at + 1)
            default: return nil
            }
        }
        guard n[at] == "\n", boxed(line) else { return nil }
        return line.dropFirst(2).allSatisfy(\.isWhitespace) ? with("", after: at + 1) : with(line + "\n" + box, after: at + 1)
    }

    /// The text as `EntryParser` reads it, its boxes as typed ones.
    public static func marks(_ text: String) -> String {
        lines(text).map { boxed($0) ? ($0.hasPrefix("☑") ? "[x] " : "[] ") + $0.dropFirst(2) : $0 }.joined(separator: "\n")
    }

    /// The text as the web's box keeps it, a document with its todos as checkboxes.
    public static func doc(_ text: String) -> JSONValue {
        var blocks: [JSONValue] = []
        var items: [JSONValue] = []
        var words: [String] = []
        func flush() {
            if !items.isEmpty { blocks.append(["type": "taskList", "content": .array(items)]); items = [] }
            if !words.isEmpty { blocks += Doc.fromText(words.joined(separator: "\n"))["content"]?.arrayValue ?? []; words = [] }
        }
        for line in lines(text) {
            if boxed(line) {
                if !words.isEmpty { flush() }
                let rest = String(line.dropFirst(2))
                items.append(["type": "taskItem", "attrs": ["checked": .bool(line.hasPrefix("☑"))], "content": [rest.isEmpty ? ["type": "paragraph"] : ["type": "paragraph", "content": .array(Doc.inlineWithLinks(rest))]]])
            } else {
                if !items.isEmpty { flush() }
                words.append(line)
            }
        }
        flush()
        return ["type": "doc", "content": .array(blocks)]
    }

    private static func lines(_ text: String) -> [String] { text.components(separatedBy: "\n") }
    private static func lineStart(_ text: String, _ at: String.Index) -> String.Index { text[..<at].lastIndex(of: "\n").map { text.index(after: $0) } ?? text.startIndex }
}
