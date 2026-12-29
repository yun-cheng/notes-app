import Foundation

/// The losing side of two edits, kept as an entry of its own (port of web's `src/domain/conflictCopy.ts`).
public enum ConflictCopy {
    static let suffix = " (conflict copy)"

    /// Whether an entry is a conflict copy. It's kept for the person to look at, so it's never sent on as something new.
    public static func isOne(_ card: Card) -> Bool { card.title.hasSuffix(suffix) }

    /// Whether two stored values say the same thing. A whole number may be written 960 or 960.0: each app writes them
    /// its own way, so the same message brought in on two devices would otherwise look like two edits.
    static func sameJson(_ a: JSONValue, _ b: JSONValue) -> Bool {
        switch (a, b) {
        case (.object(let x), .object(let y)):
            x.count == y.count && x.allSatisfy { key, value in y[key].map { sameJson(value, $0) } ?? false }
        case (.array(let x), .array(let y)):
            x.count == y.count && zip(x, y).allSatisfy { sameJson($0, $1) }
        case (.int(let i), .double(let d)), (.double(let d), .int(let i)):
            Double(i) == d
        default:
            a == b
        }
    }

    static func sameWords(_ a: Card, _ b: Card) -> Bool {
        a.title == b.title && sameJson(a.content, b.content) && sameJson(.array(a.morePages), .array(b.morePages))
    }
}
