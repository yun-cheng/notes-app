import Foundation

/// Per-space anonymous aliases, `@Handle` mention tokens, invite-link/entry-link URLs, and deep-link parsing.
/// Mirrors `src/domain/aliases.ts` and `src/ui/spaceMembers.ts`.
public enum Aliases {
    public static let minLength = 2
    /// Any fixed day works: due words are only matched for their shape here, never resolved to a date.
    @usableFromInline static let referenceDay = "2026-01-01"
    public static let maxLength = 32

    public static let adjectives: [String] = [
        "Amber", "Blue", "Cedar", "Coral", "Fern", "Indigo", "Maple", "Misty",
        "Ochre", "River", "Sage", "Silver", "Sunny", "Velvet",
    ]

    public static let animals: [String] = [
        "Badger", "Crane", "Finch", "Fox", "Heron", "Lynx", "Newt", "Otter",
        "Owl", "Panda", "Robin", "Seal", "Swift", "Wren",
    ]

    public static let reservedHandles: Set<String> = [
        "today", "tomorrow",
        "sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday",
        "sun", "mon", "tue", "wed", "thu", "fri", "sat",
        "daily", "weekdays", "weekly", "monthly", "yearly",
        "everyone", "all",
    ]

    /// Converts a display name or space alias into a compact single-word `@mention` handle (e.g. `"Blue Otter"` -> `"BlueOtter"`).
    public static func mentionHandle(_ name: String) -> String {
        let parts = name
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(whereSeparator: \.isWhitespace)
            .map { part in
                String(part.unicodeScalars.filter { scalar in
                    CharacterSet.alphanumerics.contains(scalar) || scalar == "_" || scalar == "-"
                })
            }
            .filter { !$0.isEmpty }
        guard !parts.isEmpty else { return "" }
        return String(parts.joined().prefix(maxLength))
    }

    /// Validates and normalizes a user-chosen space alias; returns `nil` if empty, too short, too long, or a reserved due word.
    public static func normalize(_ raw: String) -> String? {
        let clean = raw.replacing(/\s+/, with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        guard clean.count >= minLength, clean.count <= maxLength else { return nil }
        let handle = mentionHandle(clean)
        guard handle.count >= minLength else { return nil }
        if reservedHandles.contains(handle.lowercased()) { return nil }
        if EntryParser.parseDue(handle, today: referenceDay) != nil { return nil }
        if TimeKey.parse(handle) != nil || Repeat.parse(handle) != nil { return nil }
        return clean
    }

    /// Picks an unused friendly alias (e.g. `"Blue Otter"`) not already present in `takenHandles` (case-insensitive).
    public static func generate(
        takenHandles: Set<String> = [],
        startAdj: Int? = nil,
        startAnimal: Int? = nil
    ) -> String {
        let used = Set(takenHandles.map { $0.lowercased() })
        let a0 = abs(startAdj ?? Int.random(in: 0..<adjectives.count)) % adjectives.count
        let b0 = abs(startAnimal ?? Int.random(in: 0..<animals.count)) % animals.count
        for i in 0..<adjectives.count {
            let adj = adjectives[(a0 + i) % adjectives.count]
            for j in 0..<animals.count {
                let animal = animals[(b0 + j) % animals.count]
                let candidate = "\(adj) \(animal)"
                if !used.contains(mentionHandle(candidate).lowercased()) {
                    return candidate
                }
            }
        }
        for n in 2..<1000 {
            let candidate = "\(adjectives[a0]) \(animals[b0]) \(n)"
            if !used.contains(mentionHandle(candidate).lowercased()) {
                return candidate
            }
        }
        return "Guest \(Int.random(in: 1000...9999))"
    }

    /// A matched `@Handle` span inside a text string.
    public struct MentionMatch: Sendable, Equatable {
        public let range: Range<String.Index>
        public let handle: String
    }

    /// Finds all `@Handle` tokens in `text` (preceded by start-of-string or whitespace/punctuation, never inside emails),
    /// excluding todo due words (`@today`, `@3pm`, `@weekly`, etc.).
    public static func findMentions(in text: String, today: String = referenceDay) -> [MentionMatch] {
        var matches: [MentionMatch] = []
        let boundaries = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "([{\"'“"))
        var idx = text.startIndex
        while idx < text.endIndex {
            if text[idx] == "@" {
                let prevOk: Bool = {
                    guard idx > text.startIndex else { return true }
                    let prev = text.index(before: idx)
                    return text[prev].unicodeScalars.allSatisfy { boundaries.contains($0) }
                }()
                if prevOk {
                    var end = text.index(after: idx)
                    while end < text.endIndex {
                        let scalars = text[end].unicodeScalars
                        let ok = scalars.allSatisfy { CharacterSet.alphanumerics.contains($0) || $0 == "_" || $0 == "-" }
                        if !ok { break }
                        end = text.index(after: end)
                    }
                    let word = String(text[text.index(after: idx)..<end])
                    if word.count >= minLength, word.count <= maxLength,
                       EntryParser.parseDue(word, today: today) == nil,
                       TimeKey.parse(word) == nil,
                       Repeat.parse(word) == nil {
                        matches.append(MentionMatch(range: idx..<end, handle: word))
                    }
                    idx = end
                    continue
                }
            }
            idx = text.index(after: idx)
        }
        return matches
    }

    /// Extracts unique lowercased `@mention` handles from plain text, excluding todo due words.
    public static func extractMentionHandles(from text: String, today: String = referenceDay) -> [String] {
        var seen = Set<String>()
        var out: [String] = []
        for m in findMentions(in: text, today: today) {
            let low = m.handle.lowercased()
            if seen.insert(low).inserted { out.append(low) }
        }
        return out
    }

    /// Author stamped on entries written into `vault`: uses the space's pseudonymous alias when joined anonymously.
    public static func authorForVault(_ author: CardAuthor?, vault: Vault?) -> CardAuthor? {
        if let alias = vault?.my_alias, !alias.isEmpty,
           let aliasId = vault?.my_alias_id, !aliasId.isEmpty {
            return CardAuthor(id: aliasId, name: alias, picture: nil)
        }
        return author
    }

    /// Direct URL to an entry (`/journal/<id>`).
    public static func directEntryURL(site: URL, cardId: String) -> URL {
        site.appending(path: "journal").appending(path: cardId)
    }

    /// Shareable invite link URL (`/join/<token>`).
    public static func inviteLinkURL(site: URL, token: String) -> URL {
        site.appending(path: "join").appending(path: token)
    }

    /// Parsed in-app deep link target from an opened URL or pasted invite link.
    public enum DeepLink: Sendable, Equatable {
        case join(token: String)
        case joinFolder(token: String)
        case entry(id: String)
        case callInvite(token: String)
        case capture(title: String?, text: String?, url: String?, vault: String?, todo: Bool)
    }

    /// Parses `/join/<token>`, `/journal/<id>`, `/call/<token>`, `/capture?...`, or `notesapp://...` equivalents.
    public static func parseDeepLink(_ url: URL) -> DeepLink? {
        let host = (url.host() ?? "").lowercased()
        let comps = url.pathComponents.filter { $0 != "/" && !$0.isEmpty }
        if host == "capture" || comps.first?.lowercased() == "capture" {
            let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            func q(_ name: String) -> String? {
                let v = items.first(where: { $0.name.lowercased() == name })?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
                return (v?.isEmpty == false) ? v : nil
            }
            let todoRaw = q("todo")?.lowercased() ?? ""
            let isTodo = todoRaw == "1" || todoRaw == "true" || q("type")?.lowercased() == "todo"
            return .capture(title: q("title"), text: q("text"), url: q("url"), vault: q("vault"), todo: isTodo)
        }
        if host == "join-folder", let tok = comps.first, !tok.isEmpty {
            return .joinFolder(token: tok)
        }
        if host == "join", let tok = comps.first, !tok.isEmpty {
            return .join(token: tok)
        }
        if host == "journal", let id = comps.first, !id.isEmpty {
            return .entry(id: id)
        }
        if host == "call", let tok = comps.first, !tok.isEmpty {
            return .callInvite(token: tok)
        }
        if let idx = comps.firstIndex(of: "join-folder"), idx + 1 < comps.count {
            return .joinFolder(token: comps[idx + 1])
        }
        if let idx = comps.firstIndex(of: "join"), idx + 1 < comps.count {
            return .join(token: comps[idx + 1])
        }
        if let idx = comps.firstIndex(of: "journal"), idx + 1 < comps.count {
            return .entry(id: comps[idx + 1])
        }
        if let idx = comps.firstIndex(of: "call"), idx + 1 < comps.count {
            return .callInvite(token: comps[idx + 1])
        }
        return nil
    }

    /// Extracts an invite token from either a full `/join/<token>` URL or a pasted raw token string.
    public static func extractInviteToken(from input: String) -> String? {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let url = URL(string: trimmed), case .join(let tok) = parseDeepLink(url) {
            return tok
        }
        if !trimmed.contains("/"), !trimmed.contains(" "), trimmed.count >= 8 {
            return trimmed
        }
        return nil
    }

    /// Redacts `/join/<token>` and `/join-folder/<token>` invite tokens before recording paths in feedback trails.
    public static func redactInviteTokens(in text: String) -> String {
        text
            .replacing(/\/join-folder\/[A-Za-z0-9_-]+/, with: "/join-folder/[redacted]")
            .replacing(/\/join\/[A-Za-z0-9_-]+/, with: "/join/[redacted]")
    }

    /// A member of a shared space formatted for `@mention` autocomplete and bubble highlighting.
    public struct SpaceMemberItem: Sendable, Equatable, Identifiable {
        public let id: String
        public let name: String
        public let handle: String
        public let anonymous: Bool
        public let isYou: Bool

        public init(id: String, name: String, handle: String, anonymous: Bool = false, isYou: Bool = false) {
            self.id = id
            self.name = name
            self.handle = handle
            self.anonymous = anonymous
            self.isYou = isYou
        }
    }

    /// Maps `VaultPeople` into `@mention`-ready member items.
    public static func spaceMemberItems(from people: VaultPeople, accountId: String) -> [SpaceMemberItem] {
        people.members.compactMap { m in
            let handle = mentionHandle(m.name)
            guard handle.count >= minLength else { return nil }
            let isSelf = m.isYou == true || (!accountId.isEmpty && m.user_id == accountId)
            return SpaceMemberItem(
                id: m.user_id,
                name: m.name,
                handle: handle,
                anonymous: m.anonymous == true,
                isYou: isSelf
            )
        }
    }
}
