import Foundation

/// Which of a PTT post's comments show.
public enum PttCommentFilter: String, CaseIterable, Sendable {
    case all, up, down, op

    /// What its menu says.
    public var menuLabel: String {
        switch self {
        case .all: "All comments"
        case .up: "Upvoted (↑)"
        case .down: "Downvoted (↓)"
        case .op: "Author (OP)"
        }
    }

    /// What the button says once it's picked.
    public var label: String {
        switch self {
        case .all: "All"
        case .up: "Upvoted"
        case .down: "Downvoted"
        case .op: "OP only"
        }
    }
}

/// Finding, filtering and blocking a feed post's comments, as the web's `PttComments.tsx` and `DcardComments.tsx`.
public enum FeedComments {
    /// Filter and Search show from this many comments on.
    public static let filtersFrom = 6

    /// A name as blocked names are compared: no leading @, no nickname in brackets, any case.
    public static func authorMatchKey(_ raw: String?) -> String {
        withoutNickname(raw ?? "").lowercased()
    }

    /// A name without its @ and PTT nickname: "alice99" for "@alice99 (Alice)".
    static func withoutNickname(_ raw: String) -> String {
        let trimmed = String(trim(raw).drop { $0 == "@" })
        let named = trim(trimmed.replacing(#/\s*\(.*\)\s*$/#, with: ""))
        return named.isEmpty ? trimmed : named
    }

    public static func blockedKeys(_ mutedAuthors: [String]?) -> Set<String> {
        Set((mutedAuthors ?? []).map(authorMatchKey)).subtracting([""])
    }

    private static func handleKey(_ authorKey: String?) -> String {
        guard let authorKey, authorKey.hasPrefix("persona:") else { return "" }
        return authorMatchKey(String(authorKey.dropFirst("persona:".count)))
    }

    /// On Dcard only a name that's one person's can be blocked: a school's is many people's, and the post's author isn't.
    public static func canBlockDcard(author: String, authorKey: String?) -> Bool {
        authorKey != nil && authorKey != "op" && !FeedDisplay.isGenericAnonymousAuthor(author)
    }

    public static func isDcardBlocked(author: String, authorKey: String?, blocked: Set<String>) -> Bool {
        canBlockDcard(author: author, authorKey: authorKey)
            && (blocked.contains(authorMatchKey(author)) || blocked.contains(handleKey(authorKey)))
    }

    /// The space's blocked names with `author` added, or taken out.
    public static func withBlocked(_ mutedAuthors: [String]?, author: String, authorKey: String? = nil, block: Bool) -> [String] {
        let names = mutedAuthors ?? []
        if block {
            return Vault.FeedSettings(enabled: true, mutedAuthors: names + [trim(author)]).mutedAuthors ?? []
        }
        let gone = Set([authorMatchKey(author), handleKey(authorKey)]).subtracting([""])
        return names.filter { !gone.contains(authorMatchKey($0)) }
    }

    /// How many comments a PTT post has: its votes count those the page leaves out.
    public static func pttTotal(_ res: PttCommentsResponse) -> Int {
        max(res.comments.count, res.pushCount + res.booCount + res.arrowCount)
    }

    public static func filterPtt(
        _ comments: [MergedPttComment],
        filter: PttCommentFilter = .all,
        postAuthor: String = "",
        onlyBy: String? = nil,
        query: String = "",
        blocked: Set<String> = []
    ) -> [MergedPttComment] {
        let q = trim(query)
        let explicit = q.wholeMatch(of: #/#([0-9]{1,5})|([0-9]{1,5})[fF樓]/#).flatMap { Int($0.1 ?? $0.2 ?? "") }
        let floor = explicit ?? (q.wholeMatch(of: #/[0-9]{1,5}/#) != nil ? Int(q) : nil)
        return comments.filter { c in
            let passes = switch filter {
            case .all: true
            case .up: c.tag == "推"
            case .down: c.tag == "噓"
            case .op: !postAuthor.isEmpty && same(c.userId, postAuthor)
            }
            if !passes { return false }
            if let onlyBy, !same(c.userId, onlyBy) { return false }
            if q.isEmpty { return true }
            if let floor, c.floor <= floor, floor <= c.endFloor { return true }
            if explicit != nil || blocked.contains(authorMatchKey(c.userId)) { return false }
            return contains(c.content, q) || contains(c.userId, q)
        }
    }

    /// Leaves its own filter to `DcardFeeds.orderComments`.
    public static func filterDcard(
        _ comments: [DcardComment],
        onlyBy: String? = nil,
        query: String = "",
        blocked: Set<String> = []
    ) -> [DcardComment] {
        let q = trim(query)
        let floor = q.wholeMatch(of: #/#?[bB]?([0-9]+)(?:-([0-9]+))?/#)
        func hits(_ author: String, _ isHost: Bool?, _ key: String?, _ content: String) -> Bool {
            let identity = DcardFeeds.uniqueCommentAuthorKey(isHost: isHost, authorKey: key, author: author)
            return !isDcardBlocked(author: author, authorKey: identity, blocked: blocked) && (contains(author, q) || contains(content, q))
        }
        return comments.filter { c in
            if let onlyBy {
                let isTheirs = DcardFeeds.uniqueCommentAuthorKey(isHost: c.isHost, authorKey: c.authorKey, author: c.author) == onlyBy
                    || c.subComments.contains { DcardFeeds.uniqueCommentAuthorKey(isHost: $0.isHost, authorKey: $0.authorKey, author: $0.author) == onlyBy }
                if !isTheirs { return false }
            }
            if q.isEmpty { return true }
            if let floor, Int(floor.1) == c.floor {
                guard let reply = floor.2 else { return true }
                return c.subComments.contains { $0.subFloor == Int(reply) }
            }
            return hits(c.author, c.isHost, c.authorKey, c.content)
                || c.subComments.contains { hits($0.author, $0.isHost, $0.authorKey, $0.content) }
        }
    }

    public static func countDcard(_ comments: [DcardComment], _ filter: DcardCommentFilterMode) -> Int {
        comments.count { passes($0, filter) }
    }

    static func passes(_ c: DcardComment, _ filter: DcardCommentFilterMode) -> Bool {
        switch filter {
        case .all: true
        case .popular: c.isPopular == true || (c.likeCount ?? 0) >= 5
        case .host: c.isHost == true || c.subComments.contains { $0.isHost == true }
        }
    }

    /// How long ago a PTT comment was written, or its own date once that's over a week.
    public static func pttTime(_ raw: String, postCreatedAt: Int64?, nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> String {
        let written = trim(raw)
        guard let at = FeedDisplay.parsePttCommentEpoch(written, postCreatedAt: postCreatedAt, nowMs: nowMs),
              (-15 * 60_000 ..< 7 * 86_400_000).contains(nowMs - at) else { return written }
        return FeedDisplay.formatRelativeTime(ms: at, nowMs: nowMs)
    }

    private static func trim(_ s: some StringProtocol) -> String { s.trimmingCharacters(in: .whitespacesAndNewlines) }
    private static func same(_ a: String, _ b: String) -> Bool { a.lowercased() == b.lowercased() }
    private static func contains(_ text: String, _ q: String) -> Bool { text.lowercased().contains(q.lowercased()) }
}
