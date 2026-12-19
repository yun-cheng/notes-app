import Foundation

/// Search across cards, as the web app's `search.ts` (MiniSearch): title, text and tags, with the title counting most,
/// words found by their start and with a small typo, and every word typed has to be found.
public struct CardSearch: Sendable {
    public struct Hit: Sendable, Hashable {
        public var card: Card
        public var snippet: String

        public init(card: Card, snippet: String) {
            self.card = card
            self.snippet = snippet
        }
    }

    struct IndexedDoc: Sendable {
        var card: Card
        var text: String
        /// For an untitled card with additional lines or pages, the body after line 1 so snippets don't repeat the displayed title.
        var bodyAfterTitle: String?
        /// Length of line 1 when untitled, so matches past the visible title (truncated line 1 or voice transcript) still surface from full text.
        var untitledFirstLineLength: Int
        var fields: [(terms: Set<String>, boost: Double)]
    }

    private var docs: [IndexedDoc] = []

    /// Splits on punctuation, and treats each CJK character as its own term because those scripts have no spaces.
    public static func tokenize(_ text: String) -> [String] {
        var tokens: [String] = []
        for m in text.matches(of: /[\p{L}\p{M}\p{N}_]+/) {
            var run = ""
            for ch in m.output {
                if ch.unicodeScalars.contains(where: isCJK) {
                    if !run.isEmpty { tokens.append(run) }
                    run = ""
                    tokens.append(String(ch))
                } else {
                    run.append(ch)
                }
            }
            if !run.isEmpty { tokens.append(run) }
        }
        return tokens
    }

    static func isCJK(_ s: Unicode.Scalar) -> Bool {
        switch s.properties.generalCategory {
        case .otherLetter:
            let v = s.value
            return (0x3040...0x30FF).contains(v) || (0x3400...0x4DBF).contains(v) || (0x4E00...0x9FFF).contains(v) || (0xF900...0xFAFF).contains(v)
                || (0xAC00...0xD7AF).contains(v) || (0x1100...0x11FF).contains(v) || (0x3130...0x318F).contains(v) || (0x20000...0x2FA1F).contains(v)
        default: return false
        }
    }

    private static func isCJKChar(_ ch: Character) -> Bool {
        ch.unicodeScalars.contains(where: isCJK)
    }

    static func terms(_ text: String) -> Set<String> { Set(tokenize(text).map { $0.lowercased() }) }

    public init(_ index: CardIndex) {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let titleOf = index.titleOf
        docs = index.live.filter { !$0.viewOnce && !$0.isExpired(chat: nil, now: now) }.map { card in
            // Words on the pages behind a card's front are found too.
            let front = index.text(card)
            let back = index.pagesText(card)
            let text = [front, back].filter { !$0.isEmpty }.joined(separator: " ")
            let tags = index.resolveTags(card.tags).map(\.title).joined(separator: " ")
            var bodyAfterTitle: String? = nil
            var untitledFirstLineLength = 0
            if card.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let lines = Doc.previewLines(card.content, titleOf: titleOf, hidden: .mask)
                    .map { $0.trimmingCharacters(in: .whitespaces) }
                    .filter { !$0.isEmpty }
                if let first = lines.first {
                    untitledFirstLineLength = first.count
                    let restFront = lines.dropFirst().joined(separator: " ")
                    let rest = [restFront, back].filter { !$0.isEmpty }.joined(separator: " ")
                    if !rest.isEmpty {
                        bodyAfterTitle = rest
                    }
                }
            }
            return IndexedDoc(
                card: card,
                text: text,
                bodyAfterTitle: bodyAfterTitle,
                untitledFirstLineLength: untitledFirstLineLength,
                fields: [(Self.terms(card.title), 3), (Self.terms(text), 1), (Self.terms(tags), 2)]
            )
        }
    }

    static func distance(_ a: [Character], _ b: [Character], limit: Int) -> Int {
        if abs(a.count - b.count) > limit { return limit + 1 }
        var prev = Array(0...b.count)
        for i in 1...max(1, a.count) where !a.isEmpty {
            var row = [i] + Array(repeating: 0, count: b.count)
            var best = row[0]
            for j in stride(from: 1, through: b.count, by: 1) {
                row[j] = min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] == b[j - 1] ? 0 : 1))
                best = min(best, row[j])
            }
            if best > limit { return limit + 1 }
            prev = row
        }
        return prev[b.count]
    }

    /// How well one typed word matches a field's words: whole, by their start, or within a small typo.
    static func match(_ query: String, in terms: Set<String>) -> Double {
        if terms.contains(query) { return 1 }
        var best = 0.0
        let fuzz = Int((Double(query.count) * 0.15).rounded())
        let q = Array(query)
        for term in terms {
            if term.hasPrefix(query) {
                best = max(best, 0.375 * Double(query.count) / Double(term.count) + 0.25)
            } else if fuzz > 0, distance(q, Array(term), limit: fuzz) <= fuzz {
                best = max(best, 0.2)
            }
        }
        return best
    }

    public func search(_ query: String) -> [Hit] {
        let words = Self.tokenize(query).map { $0.lowercased() }
        guard !words.isEmpty else { return [] }
        var scored: [(Hit, Double)] = []
        for doc in docs {
            var score = 0.0
            var all = true
            var found: [String] = []
            for word in words {
                let s = doc.fields.map { Self.match(word, in: $0.terms) * $0.boost }.reduce(0, +)
                if s == 0 {
                    all = false
                    break
                }
                score += s
                found.append(word)
            }
            if all {
                let snippetSource = Self.snippetSource(for: doc, matched: found)
                scored.append((Hit(card: doc.card, snippet: Self.snippet(snippetSource, found)), score))
            }
        }
        return scored.sorted { $0.1 > $1.1 }.map(\.0)
    }

    private static func snippetSource(for doc: IndexedDoc, matched terms: [String]) -> String {
        guard let rest = doc.bodyAfterTitle else { return doc.text }
        let restLower = rest.lowercased()
        let matchedInRest = terms.contains { restLower.contains($0) }
        if !matchedInRest {
            let fullLower = doc.text.lowercased()
            let visibleTitleLength = min(doc.untitledFirstLineLength, Doc.firstLineMax - 1)
            if terms.contains(where: { term in
                guard !term.isEmpty, let range = fullLower.range(of: term) else { return false }
                return fullLower.distance(from: fullLower.startIndex, to: range.lowerBound) >= visibleTitleLength
            }) {
                return doc.text
            }
        }
        return rest
    }

    static func snippet(_ text: String, _ terms: [String], width: Int = 140) -> String {
        let chars = Array(text)
        guard !chars.isEmpty else { return "" }
        let lower = text.lowercased()
        let match: (start: Int, end: Int)? = terms.compactMap { term -> (Int, Int)? in
            guard !term.isEmpty, let range = lower.range(of: term.lowercased()) else { return nil }
            let lo = min(chars.count, lower.distance(from: lower.startIndex, to: range.lowerBound))
            let hi = min(chars.count, lower.distance(from: lower.startIndex, to: range.upperBound))
            return (lo, hi)
        }.min(by: { $0.0 < $1.0 })
        let at = match?.start ?? 0
        let leadIn = min(40, max(0, width / 3))
        var start = max(0, at - leadIn)

        // Snap start forward to a word boundary within 20 chars without skipping CJK or the matched term.
        if start > 0 && start < chars.count {
            let maxSnap = min(chars.count, start + 20, match?.start ?? chars.count)
            if chars[start].isWhitespace {
                while start < maxSnap && chars[start].isWhitespace { start += 1 }
            } else if !chars[start - 1].isWhitespace && !isCJKChar(chars[start - 1]) && !isCJKChar(chars[start]) {
                var i = start
                while i < maxSnap && !chars[i].isWhitespace { i += 1 }
                if i < maxSnap {
                    while i < maxSnap && chars[i].isWhitespace { i += 1 }
                    if i < chars.count && i <= (match?.start ?? chars.count) {
                        start = i
                    }
                }
            }
        }

        var end = min(chars.count, start + width)

        // Snap end back to a word boundary within 20 chars without truncating CJK or the matched term.
        if end < chars.count && end > start {
            if !chars[end - 1].isWhitespace && !chars[end].isWhitespace && !isCJKChar(chars[end - 1]) && !isCJKChar(chars[end]) {
                let matchFloor = match.map { $0.start < end ? min(end, $0.end) : start } ?? start
                let minSnap = max(start, end - 20, matchFloor)
                var i = end - 1
                while i >= minSnap && !chars[i].isWhitespace { i -= 1 }
                if i >= minSnap && i > start && chars[i].isWhitespace {
                    end = i
                }
            }
            while end > start && chars[end - 1].isWhitespace { end -= 1 }
        }

        let body = start < end ? String(chars[start..<end]) : ""
        return (start > 0 ? "…" : "") + body + (end < chars.count ? "…" : "")
    }
}
