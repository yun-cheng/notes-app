import Foundation

/// Deterministic 7-color sender palette index matching the web's `senderColor.ts`:
/// Telegram-imported senders use Telegram's `id % 7`; other accounts hash their author ID.
/// Order: 0 red, 1 orange, 2 violet, 3 green, 4 cyan, 5 blue, 6 pink.
public enum SenderColors {
    public static let count = 7

    public static func index(for authorId: String) -> Int {
        if let m = authorId.wholeMatch(of: /^telegram:(?:user|chat|channel)(\d+)$/) {
            // Exact arbitrary-precision decimal mod 7 (matching BigInt(digits) % 7n).
            var rem = 0
            for ch in m.1 {
                if let d = ch.wholeNumberValue {
                    rem = (rem * 10 + d) % count
                }
            }
            return rem
        }
        var hash: UInt32 = 0
        for unit in authorId.utf16 {
            hash = hash &* 31 &+ UInt32(unit)
        }
        return Int(hash % UInt32(count))
    }
}

/// Chat grouping, 1-on-1 rules, and reaction attribution helpers matching the web app.
public enum ChatDisplay {
    public static let groupGapMs: Int64 = 5 * 60_000
    private static let namedLimit = 3

    /// Whether `current` continues a 5-minute run after `prev` (same sender, or both own), in written/newest order.
    public static func isGrouped(
        current: StreamItem,
        after prev: StreamItem?,
        accountId: String,
        sort: StreamFilter.Sort
    ) -> Bool {
        guard sort == .written || sort == .newest,
              let prev,
              !current.card.isService,
              !prev.card.isService,
              abs(current.at - prev.at) <= groupGapMs else {
            return false
        }
        let a = current.card.author?.id
        let b = prev.card.author?.id
        let aMine = a == nil || a == accountId
        let bMine = b == nil || b == accountId
        if aMine && bMine { return true }
        guard let a, let b, !a.isEmpty else { return false }
        return a == b
    }

    /// Maps `author.id -> author.name` across entries (for reaction attribution and reply colors).
    public static func authorNamesById(_ cards: [Card]) -> [String: String] {
        var map: [String: String] = [:]
        for card in cards {
            if let a = card.author, !a.id.isEmpty, !a.name.isEmpty {
                map[a.id] = a.name
            }
        }
        return map
    }

    /// Distinct non-self author IDs seen in a space's entries (used for legacy 1-on-1 detection).
    public static func otherAuthorsCount(_ cards: [Card], accountId: String) -> Int {
        var others = Set<String>()
        for card in cards {
            if let a = card.author, !a.id.isEmpty, a.id != accountId {
                others.insert(a.id)
            }
        }
        return others.count
    }

    /// Who reacted, matching `reactions.ts` `reactedBy`:
    /// `"You"`, `"You and Sam"`, `"You, Sam and 2 others"`, `"Sam, Leo and 2 others"`, `"1 person"`, `"3 people"`.
    public static func reactedBy(
        by: [String],
        me: String,
        nameOf: (String) -> String?
    ) -> String {
        let count = by.count
        guard count > 0 else { return "" }
        let mine = !me.isEmpty && by.contains(me)
        var seen = Set<String>()
        var named: [String] = []
        let limit = mine ? namedLimit - 1 : namedLimit
        for id in by where id != me {
            if let name = nameOf(id), !name.isEmpty, seen.insert(name).inserted {
                named.append(name)
                if named.count >= limit { break }
            }
        }
        var shown: [String] = []
        if mine { shown.append("You") }
        shown.append(contentsOf: named)
        let others = count - shown.count
        if named.isEmpty && !mine {
            return count == 1 ? "1 person" : "\(count) people"
        }
        if others <= 0 {
            if shown.count == 1 { return shown[0] }
            return "\(shown.dropLast().joined(separator: ", ")) and \(shown.last!)"
        }
        return "\(shown.joined(separator: ", ")) and \(others) \(others == 1 ? "other" : "others")"
    }
}

/// Space system event lines matching the web's `spaceEvents.ts`.
public enum SpaceEvents {
    public static let eventIdPrefix = "space-event:"

    public static func isEventLine(_ id: String) -> Bool {
        id.hasPrefix(eventIdPrefix)
    }

    /// `"Ann pinned “Saturday?”"` (quoted snippet capped at 40 chars), or `"Ann pinned a message"`.
    public static func pinLine(who: String, quote: String?) -> String {
        let words = (quote ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
        guard !words.isEmpty else { return "\(who) pinned a message" }
        let clipped = words.count > 40 ? String(words.prefix(39)) + "…" : words
        return "\(who) pinned “\(clipped)”"
    }

    /// Human-readable event line with `You` for self.
    public static func eventLine(_ event: SpaceEvent, me: String, quote: String? = nil) -> String {
        func name(_ p: SpaceEvent.Person?) -> String {
            guard let p else { return "Someone" }
            if let id = p.id, !id.isEmpty, id == me { return "You" }
            return p.name.isEmpty ? "Someone" : p.name
        }
        let actor = name(event.actor)
        switch event.kind {
        case .created:
            return "\(actor) created the space"
        case .added:
            let who = name(event.who)
            return "\(actor) added \(who == "You" ? "you" : who)"
        case .joined:
            return "\(actor) joined"
        case .left:
            return "\(actor) left"
        case .removed:
            let who = name(event.who)
            return "\(actor) removed \(who == "You" ? "you" : who)"
        case .renamed:
            return "\(actor) renamed the space to “\(event.name ?? "")”"
        case .pinned:
            return pinLine(who: actor, quote: quote)
        }
    }

    /// Interleaves space events chronologically into an oldest-first stream (omitting `created` when older entries exist).
    public static func withEvents(
        _ items: [StreamItem],
        events: [SpaceEvent],
        me: String,
        calendar: Calendar = .current
    ) -> [StreamItem] {
        let shown = events
            .filter { $0.kind != .created || items.isEmpty || items[0].at >= $0.at }
            .sorted { $0.at < $1.at }
        guard !shown.isEmpty else { return items }
        let lines: [StreamItem] = shown.map { e in
            let text = eventLine(e, me: me)
            let payload: [String: JSONValue] = [
                "type": "note",
                "title": .string(text),
                "content": Doc.empty,
                "tags": [],
                "createdAt": .int(e.at),
                "service": .string(e.kind.rawValue),
            ]
            let card = Card(id: "\(eventIdPrefix)\(e.id)", vaultId: "", updatedAt: e.at, deleted: false, seq: 0, payload: payload)
            return StreamItem(card: card, day: DateKey.of(Date(ms: e.at), calendar: calendar), at: e.at)
        }
        var out: [StreamItem] = []
        out.reserveCapacity(items.count + lines.count)
        var j = 0
        for item in items {
            while j < lines.count && lines[j].at <= item.at {
                out.append(lines[j])
                j += 1
            }
            out.append(item)
        }
        while j < lines.count {
            out.append(lines[j])
            j += 1
        }
        return out
    }
}
