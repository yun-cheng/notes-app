import Foundation

public struct PttBoardPreset: Sendable, Hashable, Identifiable {
    public let board: String
    public let label: String
    public let category: String
    public var id: String { board }
    /// Its name and what it's about, said once where they're the same (NBA).
    public var shown: String { label == board ? board : "\(board) \(label)" }

    public init(board: String, label: String, category: String) {
        self.board = board
        self.label = label
        self.category = category
    }
}

public struct FeedSourcePreset: Sendable, Hashable, Identifiable {
    public let id: String
    public let mode: String
    public let platform: String
    public let name: String
    public let subtitle: String
    public let badge: String
    public let defaultSpaceName: String

    public init(id: String, mode: String, platform: String, name: String, subtitle: String, badge: String, defaultSpaceName: String) {
        self.id = id
        self.mode = mode
        self.platform = platform
        self.name = name
        self.subtitle = subtitle
        self.badge = badge
        self.defaultSpaceName = defaultSpaceName
    }
}

public struct PttCommentMedia: Sendable, Hashable {
    public let images: [URL]
    public let youtubeURLs: [URL]

    public init(images: [URL], youtubeURLs: [URL]) {
        self.images = images
        self.youtubeURLs = youtubeURLs
    }
}

public enum PttPushTone: String, Sendable {
    case boom, hot, warm, boo, neutral
}

public enum PttFeeds {
    public static let boardPresets: [PttBoardPreset] = [
        PttBoardPreset(board: "Gossiping", label: "八卦", category: "熱門"),
        PttBoardPreset(board: "Stock", label: "股板", category: "理財"),
        PttBoardPreset(board: "Soft_Job", label: "軟體工作", category: "科技"),
        PttBoardPreset(board: "Tech_Job", label: "科技業", category: "科技"),
        PttBoardPreset(board: "C_Chat", label: "西洽 ACG", category: "娛樂"),
        PttBoardPreset(board: "Lifeismoney", label: "省錢", category: "生活"),
        PttBoardPreset(board: "MobileComm", label: "手機通訊", category: "科技"),
        PttBoardPreset(board: "NBA", label: "NBA", category: "運動"),
        PttBoardPreset(board: "Baseball", label: "棒球", category: "運動"),
        PttBoardPreset(board: "Beauty", label: "表特", category: "熱門"),
        PttBoardPreset(board: "Japan_Travel", label: "日旅", category: "旅遊"),
        PttBoardPreset(board: "home-sale", label: "房板", category: "理財"),
    ]

    public static let minPushOptions: [(value: Int, label: String)] = [
        (0, "All posts"),
        (10, "≥ 10 推"),
        (30, "≥ 30 推"),
        (50, "≥ 50 推"),
        (100, "爆 (100+ 推)"),
    ]

    public static let commonTags: [String] = ["情報", "新聞", "討論", "標的", "心得", "問卦", "請益", "爆卦", "LIVE", "正妹"]

    public static let feedSourceCatalog: [FeedSourcePreset] = [
        FeedSourcePreset(id: "ptt", mode: "ptt", platform: "ptt", name: "PTT 批踢踢", subtitle: "Taiwan BBS boards with live 推文", badge: "Zero-login", defaultSpaceName: "PTT"),
        FeedSourcePreset(id: "dcard", mode: "dcard", platform: "dcard", name: "Dcard 低卡", subtitle: "Taiwan Dcard forums with likes and comments", badge: "Extension / RSSHub", defaultSpaceName: "Dcard"),
        FeedSourcePreset(id: "rss", mode: "rss", platform: "rss", name: "RSS / Website", subtitle: "Blogs, Substacks, news, or RSSHub", badge: "Auto-discover", defaultSpaceName: "News"),
        FeedSourcePreset(id: "youtube", mode: "rss", platform: "youtube", name: "YouTube", subtitle: "Channel page or Atom feed", badge: "Zero-login", defaultSpaceName: "YouTube"),
        FeedSourcePreset(id: "reddit", mode: "reddit", platform: "reddit", name: "Reddit", subtitle: "Public subreddit RSS feed", badge: "Zero-login", defaultSpaceName: "Reddit"),
        FeedSourcePreset(id: "ptt-live", mode: "push", platform: "ptt", name: "PTT 即時 BBS", subtitle: "Zero-lag PyPtt bridge with your PTT account", badge: "Real-time", defaultSpaceName: "PTT Live"),
        FeedSourcePreset(id: "instagram", mode: "push", platform: "instagram", name: "Instagram", subtitle: "Browser extension or instagrapi bridge", badge: "Push bridge", defaultSpaceName: "Instagram"),
        FeedSourcePreset(id: "threads", mode: "push", platform: "threads", name: "Threads", subtitle: "Browser extension", badge: "Push bridge", defaultSpaceName: "Threads"),
        FeedSourcePreset(id: "x", mode: "push", platform: "x", name: "X (Twitter)", subtitle: "Browser extension or twikit bridge", badge: "Push bridge", defaultSpaceName: "X"),
        FeedSourcePreset(id: "facebook", mode: "push", platform: "facebook", name: "Facebook", subtitle: "Browser extension", badge: "Push bridge", defaultSpaceName: "Facebook"),
    ]

    private static let redditHosts: Set<String> = [
        "reddit.com",
        "www.reddit.com",
        "old.reddit.com",
        "new.reddit.com",
        "sh.reddit.com",
        "m.reddit.com",
    ]

    private static let youtubeHosts: Set<String> = [
        "youtube.com",
        "www.youtube.com",
        "m.youtube.com",
        "youtu.be",
    ]

    private static func hasURIScheme(_ s: String) -> Bool {
        guard let colon = s.firstIndex(of: ":"), colon > s.startIndex else { return false }
        let prefix = s[..<colon]
        guard let first = prefix.unicodeScalars.first,
              (first.value >= 0x41 && first.value <= 0x5A) || (first.value >= 0x61 && first.value <= 0x7A) else {
            return false
        }
        return prefix.unicodeScalars.allSatisfy { sc in
            isAsciiAlphaNum(sc) || sc == "+" || sc == "." || sc == "-"
        }
    }

    private static func isYouTubeHandle(_ s: String) -> Bool {
        guard s.hasPrefix("@"), (3...41).contains(s.count) else { return false }
        return s.dropFirst().unicodeScalars.allSatisfy { sc in
            isAsciiAlphaNum(sc) || sc == "." || sc == "_" || sc == "-"
        }
    }

    private static func isValidSubreddit(_ s: String) -> Bool {
        guard (2...30).contains(s.count), let first = s.unicodeScalars.first, isAsciiAlphaNum(first) else { return false }
        return s.unicodeScalars.allSatisfy { isAsciiAlphaNum($0) || $0 == "_" }
    }

    public static func normalizeRedditSubreddit(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        var bare = trimmed
        let lower = bare.lowercased()
        if lower.hasPrefix("/r/") { bare = String(bare.dropFirst(3)) }
        else if lower.hasPrefix("r/") { bare = String(bare.dropFirst(2)) }
        if bare.hasSuffix("/") { bare = String(bare.dropLast()) }
        if isValidSubreddit(bare) { return bare }
        if hasURIScheme(trimmed), !lower.hasPrefix("http://"), !lower.hasPrefix("https://") { return nil }
        let withScheme = (lower.hasPrefix("http://") || lower.hasPrefix("https://")) ? trimmed : "https://\(trimmed)"
        guard let url = URL(string: withScheme),
              url.user == nil, url.password == nil,
              let host = url.host()?.lowercased(),
              redditHosts.contains(host) else {
            return nil
        }
        let comps = url.path().split(separator: "/").map(String.init)
        guard comps.count >= 2, comps[0].lowercased() == "r", isValidSubreddit(comps[1]) else { return nil }
        return comps[1]
    }

    public static func normalizeFeedURL(_ raw: String, presetId: String = "rss") -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let candidate: String
        if presetId == "youtube" && isYouTubeHandle(trimmed) {
            candidate = "https://www.youtube.com/\(trimmed)"
        } else if hasURIScheme(trimmed) {
            candidate = trimmed
        } else {
            candidate = "https://\(trimmed)"
        }
        guard let safe = safeHttpURL(candidate),
              let host = safe.host()?.lowercased(),
              host.contains(".") else {
            return nil
        }
        if presetId == "youtube" && !youtubeHosts.contains(host) { return nil }
        return safe
    }

    /// The boards picked and typed, each once, and the first typed one that isn't a board.
    public static func boardChoice(picked: [String], typed: String) -> (boards: [String], invalid: String?) {
        let parts = typed.split { $0 == "," || $0 == "，" || $0.isWhitespace }.map(String.init)
        var seen = Set<String>()
        let boards = (picked + parts).compactMap(normalizeBoardName).filter { seen.insert($0.lowercased()).inserted }
        return (boards, parts.first { normalizeBoardName($0) == nil })
    }

    /// The name offered for a space of one website, channel or subreddit. PTT's and Dcard's go by their boards (`FeedSpaceChoice`).
    static func suggestFeedSpaceName(presetId: String, url: String = "", subreddit: String = "") -> String {
        let preset = feedSourceCatalog.first(where: { $0.id == presetId }) ?? feedSourceCatalog[0]
        switch preset.mode {
        case "reddit":
            if let sub = normalizeRedditSubreddit(subreddit) { return "r/\(sub)" }
            return preset.defaultSpaceName
        case "rss":
            let trimmed = url.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return preset.defaultSpaceName }
            if preset.id == "youtube" && isYouTubeHandle(trimmed) { return "YouTube \(trimmed)" }
            if let u = normalizeFeedURL(trimmed, presetId: preset.id) {
                if preset.id == "youtube" {
                    let comps = u.path().split(separator: "/").map(String.init)
                    if let first = comps.first, isYouTubeHandle(first) {
                        return "YouTube \(first)"
                    }
                    return "YouTube"
                }
                if let host = u.host(), !host.isEmpty {
                    let clean = host.lowercased().hasPrefix("www.") ? String(host.dropFirst(4)) : host
                    return String(clean.prefix(60))
                }
            }
            return preset.defaultSpaceName
        default:
            return preset.defaultSpaceName
        }
    }

    private static func isAsciiAlphaNum(_ scalar: UnicodeScalar) -> Bool {
        let v = scalar.value
        return (v >= 0x30 && v <= 0x39) || (v >= 0x41 && v <= 0x5A) || (v >= 0x61 && v <= 0x7A)
    }

    private static func isAsciiDigit(_ scalar: UnicodeScalar) -> Bool {
        scalar.value >= 0x30 && scalar.value <= 0x39
    }

    private static func isValidBoardName(_ s: String) -> Bool {
        guard !s.isEmpty, s.count <= 40, let first = s.unicodeScalars.first else { return false }
        guard isAsciiAlphaNum(first) else { return false }
        return s.unicodeScalars.allSatisfy { sc in
            isAsciiAlphaNum(sc) || sc == "_" || sc == "." || sc == "-"
        }
    }

    private static func isValidArticleFilename(_ file: String) -> Bool {
        let lower = file.lowercased()
        guard lower.hasSuffix(".html") else { return false }
        let stem = String(file.dropLast(5))
        let parts = stem.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return false }
        let prefix = parts[0].uppercased()
        let mid = parts[2].uppercased()
        return (prefix == "M" || prefix == "G")
            && (9...12).contains(parts[1].count)
            && parts[1].unicodeScalars.allSatisfy(isAsciiDigit)
            && mid == "A"
            && (1...8).contains(parts[3].count)
            && parts[3].unicodeScalars.allSatisfy(isAsciiAlphaNum)
    }

    private static func boardFromPttPath(_ rawPath: String) -> String? {
        let noFrag = rawPath.split(separator: "#", maxSplits: 1).first.map(String.init) ?? rawPath
        let noQuery = noFrag.split(separator: "?", maxSplits: 1).first.map(String.init) ?? noFrag
        let comps = noQuery.split(separator: "/").map(String.init)
        guard !comps.isEmpty else { return nil }
        let head = comps[0].lowercased()
        if head == "bbs", comps.count >= 2, isValidBoardName(comps[1]) {
            if comps.count == 2 { return comps[1] }
            if comps.count == 3 {
                let tail = comps[2].lowercased()
                if tail.hasPrefix("index"), tail.hasSuffix(".html") {
                    let mid = tail.dropFirst(5).dropLast(5)
                    if mid.unicodeScalars.allSatisfy(isAsciiDigit) { return comps[1] }
                }
                if isValidArticleFilename(comps[2]) {
                    return comps[1]
                }
            }
            return nil
        }
        if head == "atom", comps.count == 2, comps[1].lowercased().hasSuffix(".xml") {
            let stem = String(comps[1].dropLast(4))
            return isValidBoardName(stem) ? stem : nil
        }
        return nil
    }

    /// Extracts a PTT board name strictly from an `http(s)://(www.)ptt.cc/...` URL (returns `nil` for bare strings or non-PTT hosts).
    public static func parseBoardURL(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host()?.lowercased(),
              host == "www.ptt.cc" || host == "ptt.cc" else {
            return nil
        }
        return boardFromPttPath(url.path())
    }

    public static func normalizeBoardName(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if isValidBoardName(trimmed) { return trimmed }
        if trimmed.lowercased().hasPrefix("/bbs/") || trimmed.lowercased().hasPrefix("bbs/") {
            return boardFromPttPath(trimmed)
        }
        let lower = trimmed.lowercased()
        let withScheme = (lower.hasPrefix("http://") || lower.hasPrefix("https://")) ? trimmed : "https://\(trimmed)"
        guard let url = URL(string: withScheme),
              let host = url.host()?.lowercased(),
              host == "www.ptt.cc" || host == "ptt.cc" else {
            return nil
        }
        return boardFromPttPath(url.path())
    }

    public static func isValidArticleURL(_ raw: String?) -> Bool {
        guard let raw else { return false }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              scheme == "https" || scheme == "http",
              let host = url.host()?.lowercased(),
              host == "www.ptt.cc" || host == "ptt.cc" else {
            return false
        }
        let comps = url.path().split(separator: "/").map(String.init)
        guard comps.count == 3,
              comps[0].lowercased() == "bbs",
              isValidBoardName(comps[1]),
              isValidArticleFilename(comps[2]) else {
            return false
        }
        return true
    }

    public static func safeHttpURL(_ raw: String?) -> URL? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host(), !host.isEmpty,
              url.user() == nil, url.password() == nil else {
            return nil
        }
        return url
    }

    public static func extractAuthorId(_ raw: String?) -> String {
        guard let raw else { return "" }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let beforeParen = trimmed.split(separator: "(", maxSplits: 1).first.map(String.init) ?? trimmed
        let beforeSpace = beforeParen.split(separator: " ", maxSplits: 1).first.map(String.init) ?? beforeParen
        return beforeSpace.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func stripSeriesPrefixes(_ raw: String) -> String {
        var rest = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        for _ in 0..<8 {
            let lower = rest.lowercased()
            if lower.hasPrefix("re:") {
                rest = String(rest.dropFirst(3)).trimmingCharacters(in: .whitespaces)
            } else if lower.hasPrefix("fw:") {
                rest = String(rest.dropFirst(3)).trimmingCharacters(in: .whitespaces)
            } else if lower.hasPrefix("[fw]") {
                rest = String(rest.dropFirst(4)).trimmingCharacters(in: .whitespaces)
            } else {
                break
            }
        }
        return rest
    }

    public static func extractTitleTag(_ title: String?) -> String? {
        guard let title else { return nil }
        let rest = stripSeriesPrefixes(title)
        guard rest.hasPrefix("["), let close = rest.firstIndex(of: "]") else { return nil }
        let inner = String(rest[rest.index(after: rest.startIndex)..<close]).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !inner.isEmpty, inner.count <= 16, !inner.contains("[") else { return nil }
        return inner
    }

    public static func normalizeSeriesKey(board: String?, title: String?) -> String? {
        guard let cleanBoard = board?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !cleanBoard.isEmpty,
              let title else { return nil }
        let collapsed = title.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        let base = stripSeriesPrefixes(collapsed)
        guard base.count >= 2 else { return nil }
        return "\(cleanBoard)::\(base.lowercased())"
    }

    public static func normalizeImageURL(_ raw: String?) -> URL? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: CharacterSet(charactersIn: " \t\r\n.,;:!?)】」"))
        guard let url = safeHttpURL(trimmed), let host = url.host()?.lowercased() else { return nil }
        let pathComps = url.path().split(separator: "/").map(String.init)
        if (host == "imgur.com" || host == "m.imgur.com"),
           pathComps.count == 1,
           (5...12).contains(pathComps[0].count),
           pathComps[0].unicodeScalars.allSatisfy(isAsciiAlphaNum) {
            return URL(string: "https://i.imgur.com/\(pathComps[0]).jpg")
        }
        if (host == "meee.com.tw" || host == "www.meee.com.tw"),
           pathComps.count == 1,
           (6...14).contains(pathComps[0].count),
           pathComps[0].unicodeScalars.allSatisfy(isAsciiAlphaNum) {
            return URL(string: "https://i.meee.com.tw/\(pathComps[0]).jpg")
        }
        guard url.scheme?.lowercased() == "https" else { return nil }
        let ext = url.pathExtension.lowercased()
        let allowedExts: Set<String> = ["jpg", "jpeg", "png", "webp", "gif", "avif"]
        return allowedExts.contains(ext) ? url : nil
    }

    public static func extractYouTubeId(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: CharacterSet(charactersIn: " \t\r\n.,;:!?)】」"))
        guard let url = safeHttpURL(trimmed), let host = url.host()?.lowercased() else { return nil }
        let comps = url.path().split(separator: "/").map(String.init)
        var candidate = ""
        if host == "youtu.be" {
            candidate = comps.first ?? ""
        } else if host == "www.youtube.com" || host == "youtube.com" || host == "m.youtube.com" {
            if url.path() == "/watch" {
                let queryItems = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
                candidate = queryItems.first(where: { $0.name == "v" })?.value ?? ""
            } else if comps.count >= 2 && (comps[0] == "shorts" || comps[0] == "live") {
                candidate = comps[1]
            }
        }
        guard candidate.count == 11,
              candidate.unicodeScalars.allSatisfy({ isAsciiAlphaNum($0) || $0 == "_" || $0 == "-" }) else {
            return nil
        }
        return candidate
    }

    private static let urlStopChars = CharacterSet.whitespacesAndNewlines
        .union(CharacterSet(charactersIn: "<>\"'\\]）」。，、"))

    private static func scanHttpURLs(in text: String) -> [String] {
        var found: [String] = []
        var cursor = text.startIndex
        while cursor < text.endIndex {
            // Search `text` directly with .caseInsensitive so Unicode case-folding that changes UTF-8 byte lengths
            // (e.g. İ -> i\u{0307}, K -> k) never produces out-of-bounds indices into `text`.
            let nextHttps = text.range(of: "https://", options: .caseInsensitive, range: cursor..<text.endIndex)
            let nextHttp = text.range(of: "http://", options: .caseInsensitive, range: cursor..<text.endIndex)
            let matchRange: Range<String.Index>?
            switch (nextHttps, nextHttp) {
            case let (a?, b?): matchRange = a.lowerBound <= b.lowerBound ? a : b
            case let (a?, nil): matchRange = a
            case let (nil, b?): matchRange = b
            case (nil, nil): matchRange = nil
            }
            guard let range = matchRange else { break }
            var end = range.upperBound
            while end < text.endIndex {
                let scalars = text[end].unicodeScalars
                if scalars.count == 1, let first = scalars.first, urlStopChars.contains(first) {
                    break
                }
                end = text.index(after: end)
            }
            let raw = String(text[range.lowerBound..<end])
                .trimmingCharacters(in: CharacterSet(charactersIn: ".,;:!?)】」"))
            if !raw.isEmpty { found.append(raw) }
            cursor = end
        }
        return found
    }

    public static func extractCommentMedia(_ text: String) -> PttCommentMedia {
        var images: [URL] = []
        var youtubeURLs: [URL] = []
        var seenImg = Set<String>()
        var seenYt = Set<String>()
        for rawHref in scanHttpURLs(in: text) {
            if images.count < 3, let img = normalizeImageURL(rawHref), seenImg.insert(img.absoluteString).inserted {
                images.append(img)
                continue
            }
            if youtubeURLs.count < 2, let ytId = extractYouTubeId(rawHref), seenYt.insert(ytId).inserted,
               let ytUrl = URL(string: "https://www.youtube.com/watch?v=\(ytId)") {
                youtubeURLs.append(ytUrl)
            }
        }
        return PttCommentMedia(images: images, youtubeURLs: youtubeURLs)
    }

    public static func formatPushLabel(_ score: Int) -> String {
        if score >= 100 { return "爆" }
        if score <= -100 { return "XX" }
        if score <= -10 { return "X\(min(9, (-score) / 10))" }
        if score > 0 { return String(score) }
        return ""
    }

    public static func pushTone(label: String?, score: Int?) -> PttPushTone {
        let clean = (label ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if clean == "爆" || (score ?? Int.min) >= 100 { return .boom }
        if clean.lowercased().hasPrefix("x") || (score ?? Int.max) <= -10 { return .boo }
        let parsed = Int(clean)
        if (score ?? Int.min) >= 30 || (parsed ?? Int.min) >= 30 { return .hot }
        if (score ?? 0) > 0 || (parsed ?? 0) > 0 { return .warm }
        return .neutral
    }

    public static func platformLabel(_ platform: String) -> String {
        switch platform.lowercased() {
        case "instagram": "Instagram"
        case "threads": "Threads"
        case "x": "X"
        case "facebook": "Facebook"
        case "youtube": "YouTube"
        case "reddit": "Reddit"
        case "bluesky": "Bluesky"
        case "mastodon": "Mastodon"
        case "ptt": "PTT"
        case "dcard": "Dcard"
        case "rss": "RSS"
        default: "Web"
        }
    }

    public static func friendlyError(_ error: Error, fallback: String) -> String {
        if let apiErr = error as? APIError {
            switch apiErr {
            case .offline: return "The server could not be reached."
            case .signedOut: return "Your session expired — sign in again."
            case .status: return fallback
            }
        }
        if let integrationErr = error as? IntegrationAPIError, !integrationErr.message.isEmpty {
            return integrationErr.message
        }
        let msg = error.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
        return msg.isEmpty ? fallback : msg
    }
}

public enum DcardGender: String, Codable, Sendable, Hashable {
    case M, F, D
}

public struct DcardSubComment: Codable, Sendable, Hashable {
    public let subFloor: Int
    public let author: String
    public let content: String
    public let likeCount: Int?
    public let isHost: Bool?
    public let gender: DcardGender?
    public let avatar: String?
    public let authorKey: String?
    public let createdAt: Int64?

    public init(
        subFloor: Int,
        author: String,
        content: String,
        likeCount: Int? = nil,
        isHost: Bool? = nil,
        gender: DcardGender? = nil,
        avatar: String? = nil,
        authorKey: String? = nil,
        createdAt: Int64? = nil
    ) {
        self.subFloor = subFloor
        self.author = author
        self.content = content
        self.likeCount = likeCount
        self.isHost = isHost
        self.gender = gender
        self.avatar = avatar
        self.authorKey = authorKey
        self.createdAt = createdAt
    }

    public var json: JSONValue {
        var obj: [String: JSONValue] = [
            "subFloor": .int(Int64(subFloor)),
            "author": .string(author),
            "content": .string(content),
        ]
        if let likeCount { obj["likeCount"] = .int(Int64(likeCount)) }
        if isHost == true { obj["isHost"] = .bool(true) }
        if let gender { obj["gender"] = .string(gender.rawValue) }
        if let avatar, !avatar.isEmpty { obj["avatar"] = .string(avatar) }
        if let authorKey, !authorKey.isEmpty { obj["authorKey"] = .string(authorKey) }
        if let createdAt { obj["createdAt"] = .int(createdAt) }
        return .object(obj)
    }

    public init?(_ json: JSONValue?) {
        guard let obj = json?.objectValue,
              let subFloor = obj["subFloor"]?.intValue.map(Int.init),
              subFloor > 0,
              let content = obj["content"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              !content.isEmpty else {
            return nil
        }
        let author = obj["author"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty ?? "匿名"
        self.init(
            subFloor: subFloor,
            author: author,
            content: content,
            likeCount: obj["likeCount"]?.intValue.map(Int.init),
            isHost: obj["isHost"]?.boolValue == true ? true : nil,
            gender: obj["gender"]?.stringValue.flatMap(DcardGender.init(rawValue:)),
            avatar: obj["avatar"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            authorKey: obj["authorKey"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            createdAt: obj["createdAt"]?.intValue
        )
    }
}

public struct DcardQuotedPost: Codable, Sendable, Hashable, Identifiable {
    public let postId: String
    public let url: String
    public let title: String
    public let excerpt: String?
    public let forum: String?
    public let forumName: String?
    public let author: String?
    public let gender: DcardGender?
    public let avatar: String?
    public let likeCount: Int?
    public let commentCount: Int?

    public var id: String { postId }

    public init(
        postId: String,
        url: String,
        title: String,
        excerpt: String? = nil,
        forum: String? = nil,
        forumName: String? = nil,
        author: String? = nil,
        gender: DcardGender? = nil,
        avatar: String? = nil,
        likeCount: Int? = nil,
        commentCount: Int? = nil
    ) {
        self.postId = postId
        self.url = url
        self.title = title
        self.excerpt = excerpt
        self.forum = forum
        self.forumName = forumName
        self.author = author
        self.gender = gender
        self.avatar = avatar
        self.likeCount = likeCount
        self.commentCount = commentCount
    }

    public var json: JSONValue {
        var obj: [String: JSONValue] = [
            "postId": .string(postId),
            "url": .string(url),
            "title": .string(title),
        ]
        if let excerpt, !excerpt.isEmpty { obj["excerpt"] = .string(excerpt) }
        if let forum, !forum.isEmpty { obj["forum"] = .string(forum) }
        if let forumName, !forumName.isEmpty { obj["forumName"] = .string(forumName) }
        if let author, !author.isEmpty { obj["author"] = .string(author) }
        if let gender { obj["gender"] = .string(gender.rawValue) }
        if let avatar, !avatar.isEmpty { obj["avatar"] = .string(avatar) }
        if let likeCount { obj["likeCount"] = .int(Int64(likeCount)) }
        if let commentCount { obj["commentCount"] = .int(Int64(commentCount)) }
        return .object(obj)
    }

    public init?(_ json: JSONValue?) {
        guard let obj = json?.objectValue,
              let postId = obj["postId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              !postId.isEmpty,
              let url = obj["url"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              let title = obj["title"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              !url.isEmpty, !title.isEmpty else {
            return nil
        }
        self.init(
            postId: postId,
            url: url,
            title: title,
            excerpt: obj["excerpt"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            forum: obj["forum"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            forumName: obj["forumName"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            author: obj["author"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            gender: obj["gender"]?.stringValue.flatMap(DcardGender.init(rawValue:)),
            avatar: obj["avatar"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            likeCount: obj["likeCount"]?.intValue.map(Int.init),
            commentCount: obj["commentCount"]?.intValue.map(Int.init)
        )
    }
}

public struct DcardComment: Codable, Sendable, Hashable, Identifiable {
    public let floor: Int
    public let commentId: String?
    public let author: String
    public let content: String
    public let likeCount: Int?
    public let isHost: Bool?
    public let isPinned: Bool?
    public let isPopular: Bool?
    public let gender: DcardGender?
    public let avatar: String?
    public let authorKey: String?
    public let createdAt: Int64?
    public let subCommentCount: Int?
    public let subComments: [DcardSubComment]

    public var id: String { commentId ?? "B\(floor)" }

    public init(
        floor: Int,
        commentId: String? = nil,
        author: String,
        content: String,
        likeCount: Int? = nil,
        isHost: Bool? = nil,
        isPinned: Bool? = nil,
        isPopular: Bool? = nil,
        gender: DcardGender? = nil,
        avatar: String? = nil,
        authorKey: String? = nil,
        createdAt: Int64? = nil,
        subCommentCount: Int? = nil,
        subComments: [DcardSubComment] = []
    ) {
        self.floor = floor
        self.commentId = commentId
        self.author = author
        self.content = content
        self.likeCount = likeCount
        self.isHost = isHost
        self.isPinned = isPinned
        self.isPopular = isPopular
        self.gender = gender
        self.avatar = avatar
        self.authorKey = authorKey
        self.createdAt = createdAt
        self.subCommentCount = subCommentCount
        self.subComments = subComments
    }

    public var json: JSONValue {
        var obj: [String: JSONValue] = [
            "floor": .int(Int64(floor)),
            "author": .string(author),
            "content": .string(content),
        ]
        if let commentId, !commentId.isEmpty { obj["commentId"] = .string(commentId) }
        if let likeCount { obj["likeCount"] = .int(Int64(likeCount)) }
        if isHost == true { obj["isHost"] = .bool(true) }
        if isPinned == true { obj["isPinned"] = .bool(true) }
        if isPopular == true { obj["isPopular"] = .bool(true) }
        if let gender { obj["gender"] = .string(gender.rawValue) }
        if let avatar, !avatar.isEmpty { obj["avatar"] = .string(avatar) }
        if let authorKey, !authorKey.isEmpty { obj["authorKey"] = .string(authorKey) }
        if let createdAt { obj["createdAt"] = .int(createdAt) }
        if let subCommentCount { obj["subCommentCount"] = .int(Int64(subCommentCount)) }
        if !subComments.isEmpty { obj["subComments"] = .array(subComments.map(\.json)) }
        return .object(obj)
    }

    public init?(_ json: JSONValue?) {
        guard let obj = json?.objectValue,
              let floor = obj["floor"]?.intValue.map(Int.init),
              floor > 0,
              let content = obj["content"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              !content.isEmpty else {
            return nil
        }
        let author = obj["author"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty ?? "匿名"
        let subs = obj["subComments"]?.arrayValue?.compactMap(DcardSubComment.init) ?? []
        self.init(
            floor: floor,
            commentId: obj["commentId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            author: author,
            content: content,
            likeCount: obj["likeCount"]?.intValue.map(Int.init),
            isHost: obj["isHost"]?.boolValue == true ? true : nil,
            isPinned: obj["isPinned"]?.boolValue == true ? true : nil,
            isPopular: obj["isPopular"]?.boolValue == true ? true : nil,
            gender: obj["gender"]?.stringValue.flatMap(DcardGender.init(rawValue:)),
            avatar: obj["avatar"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            authorKey: obj["authorKey"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            createdAt: obj["createdAt"]?.intValue,
            subCommentCount: obj["subCommentCount"]?.intValue.map(Int.init),
            subComments: subs
        )
    }
}

/// Origin metadata stored on entries imported from a connected RSS / PTT / Dcard / social feed.
public struct CardFeedSource: Sendable, Hashable {
    public let platform: String
    public let source: String?
    public let author: String?
    public let url: String?
    public let images: [String]
    public let archivedImages: [String]
    public let externalId: String?
    /// When the server brought it into the space: posts don't arrive in the order they were published.
    public let importedAt: Int64?
    public let pttBoard: String?
    public let pttPushLabel: String?
    public let pttPushScore: Int?
    public let pttCommentCount: Int?
    public let dcardForum: String?
    public let dcardForumName: String?
    public let dcardLikeCount: Int?
    public let dcardCommentCount: Int?
    public let dcardCollectionCount: Int?
    public let dcardImpressions: Int?
    public let dcardImpressionLabel: String?
    public let dcardAuthorGender: DcardGender?
    public let dcardAuthorAvatar: String?
    public let dcardTopics: [String]
    public let dcardQuotedPosts: [DcardQuotedPost]
    public let dcardComments: [DcardComment]

    public init(
        platform: String,
        source: String? = nil,
        author: String? = nil,
        url: String? = nil,
        images: [String] = [],
        archivedImages: [String] = [],
        externalId: String? = nil,
        importedAt: Int64? = nil,
        pttBoard: String? = nil,
        pttPushLabel: String? = nil,
        pttPushScore: Int? = nil,
        pttCommentCount: Int? = nil,
        dcardForum: String? = nil,
        dcardForumName: String? = nil,
        dcardLikeCount: Int? = nil,
        dcardCommentCount: Int? = nil,
        dcardCollectionCount: Int? = nil,
        dcardImpressions: Int? = nil,
        dcardImpressionLabel: String? = nil,
        dcardAuthorGender: DcardGender? = nil,
        dcardAuthorAvatar: String? = nil,
        dcardTopics: [String] = [],
        dcardQuotedPosts: [DcardQuotedPost] = [],
        dcardComments: [DcardComment] = []
    ) {
        self.platform = platform
        self.source = source
        self.author = author
        self.url = url
        self.images = images
        self.archivedImages = archivedImages
        self.externalId = externalId
        self.importedAt = importedAt
        self.pttBoard = pttBoard
        self.pttPushLabel = pttPushLabel
        self.pttPushScore = pttPushScore
        self.pttCommentCount = pttCommentCount
        self.dcardForum = dcardForum
        self.dcardForumName = dcardForumName
        self.dcardLikeCount = dcardLikeCount
        self.dcardCommentCount = dcardCommentCount
        self.dcardCollectionCount = dcardCollectionCount
        self.dcardImpressions = dcardImpressions
        self.dcardImpressionLabel = dcardImpressionLabel
        self.dcardAuthorGender = dcardAuthorGender
        self.dcardAuthorAvatar = dcardAuthorAvatar
        self.dcardTopics = dcardTopics
        self.dcardQuotedPosts = dcardQuotedPosts
        self.dcardComments = dcardComments
    }

    public var isPttArticle: Bool { PttFeeds.isValidArticleURL(url) }
    public var isDcardPost: Bool { platform.lowercased() == "dcard" }
    public var platformLabel: String { PttFeeds.platformLabel(platform) }

    public var json: JSONValue {
        var obj: [String: JSONValue] = ["platform": .string(platform)]
        if let source, !source.isEmpty { obj["source"] = .string(source) }
        if let author, !author.isEmpty { obj["author"] = .string(author) }
        if let url, !url.isEmpty { obj["url"] = .string(url) }
        if !images.isEmpty { obj["images"] = .array(images.map(JSONValue.string)) }
        if !archivedImages.isEmpty { obj["archivedImages"] = .array(archivedImages.map(JSONValue.string)) }
        if let externalId, !externalId.isEmpty { obj["externalId"] = .string(externalId) }
        if let importedAt { obj["importedAt"] = .int(importedAt) }
        if let pttBoard, !pttBoard.isEmpty { obj["pttBoard"] = .string(pttBoard) }
        if let pttPushLabel, !pttPushLabel.isEmpty { obj["pttPushLabel"] = .string(pttPushLabel) }
        if let pttPushScore { obj["pttPushScore"] = .int(Int64(pttPushScore)) }
        if let pttCommentCount { obj["pttCommentCount"] = .int(Int64(pttCommentCount)) }
        if let dcardForum, !dcardForum.isEmpty { obj["dcardForum"] = .string(dcardForum) }
        if let dcardForumName, !dcardForumName.isEmpty { obj["dcardForumName"] = .string(dcardForumName) }
        if let dcardLikeCount { obj["dcardLikeCount"] = .int(Int64(dcardLikeCount)) }
        if let dcardCommentCount { obj["dcardCommentCount"] = .int(Int64(dcardCommentCount)) }
        if let dcardCollectionCount { obj["dcardCollectionCount"] = .int(Int64(dcardCollectionCount)) }
        if let dcardImpressions { obj["dcardImpressions"] = .int(Int64(dcardImpressions)) }
        if let dcardImpressionLabel, !dcardImpressionLabel.isEmpty { obj["dcardImpressionLabel"] = .string(dcardImpressionLabel) }
        if let dcardAuthorGender { obj["dcardAuthorGender"] = .string(dcardAuthorGender.rawValue) }
        if let dcardAuthorAvatar, !dcardAuthorAvatar.isEmpty { obj["dcardAuthorAvatar"] = .string(dcardAuthorAvatar) }
        if !dcardTopics.isEmpty { obj["dcardTopics"] = .array(dcardTopics.map(JSONValue.string)) }
        if !dcardQuotedPosts.isEmpty { obj["dcardQuotedPosts"] = .array(dcardQuotedPosts.map(\.json)) }
        if !dcardComments.isEmpty { obj["dcardComments"] = .array(dcardComments.map(\.json)) }
        return .object(obj)
    }

    public init?(_ json: JSONValue?) {
        guard let obj = json?.objectValue,
              let platform = obj["platform"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              !platform.isEmpty else {
            return nil
        }
        let images = obj["images"]?.arrayValue?
            .compactMap { $0.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { $0.hasPrefix("https://") || $0.hasPrefix("http://") } ?? []
        let archivedImages = obj["archivedImages"]?.arrayValue?
            .compactMap { $0.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { $0.hasPrefix("https://") || $0.hasPrefix("http://") } ?? []
        let topics = obj["dcardTopics"]?.arrayValue?
            .compactMap { $0.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty } ?? []
        let quotedPosts = obj["dcardQuotedPosts"]?.arrayValue?.compactMap(DcardQuotedPost.init) ?? []
        let comments = obj["dcardComments"]?.arrayValue?.compactMap(DcardComment.init) ?? []
        self.init(
            platform: platform,
            source: obj["source"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            author: obj["author"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            url: obj["url"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            images: images,
            archivedImages: archivedImages,
            externalId: obj["externalId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            importedAt: obj["importedAt"]?.intValue.flatMap { $0 > 0 ? $0 : nil },
            pttBoard: obj["pttBoard"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            pttPushLabel: obj["pttPushLabel"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            pttPushScore: obj["pttPushScore"]?.intValue.map(Int.init),
            pttCommentCount: obj["pttCommentCount"]?.intValue.map(Int.init),
            dcardForum: obj["dcardForum"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            dcardForumName: obj["dcardForumName"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            dcardLikeCount: obj["dcardLikeCount"]?.intValue.map(Int.init),
            dcardCommentCount: obj["dcardCommentCount"]?.intValue.map(Int.init),
            dcardCollectionCount: obj["dcardCollectionCount"]?.intValue.map(Int.init),
            dcardImpressions: obj["dcardImpressions"]?.intValue.map(Int.init),
            dcardImpressionLabel: obj["dcardImpressionLabel"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            dcardAuthorGender: obj["dcardAuthorGender"]?.stringValue.flatMap(DcardGender.init(rawValue:)),
            dcardAuthorAvatar: obj["dcardAuthorAvatar"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            dcardTopics: topics,
            dcardQuotedPosts: quotedPosts,
            dcardComments: comments
        )
    }
}

public struct SpaceFeedItem: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let vaultId: String
    public let kind: String
    public let platform: String
    public let url: String?
    public let title: String
    public let intervalMinutes: Int
    public let nextPollAt: Int64
    public let lastPolledAt: Int64?
    public let lastError: String?
    public let lastItemCount: Int
    public let paused: Bool
    public let createdAt: Int64
    public let updatedAt: Int64

    public init(
        id: String,
        vaultId: String,
        kind: String,
        platform: String,
        url: String? = nil,
        title: String,
        intervalMinutes: Int = 30,
        nextPollAt: Int64 = 0,
        lastPolledAt: Int64? = nil,
        lastError: String? = nil,
        lastItemCount: Int = 0,
        paused: Bool = false,
        createdAt: Int64 = 0,
        updatedAt: Int64 = 0
    ) {
        self.id = id
        self.vaultId = vaultId
        self.kind = kind
        self.platform = platform
        self.url = url
        self.title = title
        self.intervalMinutes = intervalMinutes
        self.nextPollAt = nextPollAt
        self.lastPolledAt = lastPolledAt
        self.lastError = lastError
        self.lastItemCount = lastItemCount
        self.paused = paused
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }
}

public struct SpaceFeedListResponse: Codable, Sendable, Equatable {
    public let feeds: [SpaceFeedItem]
}

public struct CreateSpaceFeedResponse: Codable, Sendable, Equatable {
    public let feed: SpaceFeedItem
    public let imported: Int?
    public let skipped: Int?
    public let token: String?
    public let pushUrl: String?
}

public struct SyncSpaceFeedResponse: Codable, Sendable, Equatable {
    public let feed: SpaceFeedItem
    public let imported: Int
    public let skipped: Int
}

public struct ClearSpaceFeedResponse: Codable, Sendable, Equatable {
    public let cleared: Int
    public let keptPinned: Int
    public var keptSaved: Int?
    public let hasMore: Bool?
}

public struct SpaceFeedPatch: Encodable, Sendable {
    public var title: String?
    public var platform: String?
    public var paused: Bool?
    public var intervalMinutes: Int?
    public var rotateToken: Bool?
    public var minPush: Int?
    public var skipAnnouncements: Bool?
    public var titleTags: [String]?
    public var keywords: [String]?
    public var authors: [String]?

    public init(
        title: String? = nil,
        platform: String? = nil,
        paused: Bool? = nil,
        intervalMinutes: Int? = nil,
        rotateToken: Bool? = nil,
        minPush: Int? = nil,
        skipAnnouncements: Bool? = nil,
        titleTags: [String]? = nil,
        keywords: [String]? = nil,
        authors: [String]? = nil
    ) {
        self.title = title
        self.platform = platform
        self.paused = paused
        self.intervalMinutes = intervalMinutes
        self.rotateToken = rotateToken
        self.minPush = minPush
        self.skipAnnouncements = skipAnnouncements
        self.titleTags = titleTags
        self.keywords = keywords
        self.authors = authors
    }
}

public struct ShortMediaResolveResponse: Codable, Sendable, Equatable {
    public let status: String
    public let url: String
    public let host: String
    public let images: [String]?
    public let videos: [String]?
    public let poster: String?
    public let mediaKind: String?
    public let title: String?
    public let description: String?
    public let uploadDate: String?
    public let fileSize: String?
    public let expiresText: String?
    public let passwordProtected: Bool?
    public let unlockedWith: String?
    public let triedPasswords: [String]?
    public let wrongPassword: Bool?
    public let reason: String?
    public let message: String?
}

public struct PttComment: Codable, Sendable, Equatable, Hashable {
    public let tag: String
    public let userId: String
    public let content: String
    public let time: String

    public init(tag: String, userId: String, content: String, time: String = "") {
        self.tag = tag
        self.userId = userId
        self.content = content
        self.time = time
    }
}

public struct PttCommentsResponse: Codable, Sendable, Equatable {
    public let board: String
    public let articleId: String
    public let url: String
    public let author: String
    public let authorId: String
    public let title: String
    public let publishedAt: Int64
    public let pushCount: Int
    public let booCount: Int
    public let arrowCount: Int
    public let netScore: Int
    public let pushLabel: String
    public let comments: [PttComment]
    public let fetchedAt: Int64
    public let cached: Bool
    public let source: String?
}

public struct FeedAiUsage: Codable, Sendable, Equatable {
    public let used: Int
    public let limit: Int
    public let remaining: Int
    public let resetsAt: String
}

public struct PttCommentsSummaryResponse: Codable, Sendable, Equatable {
    public let summary: String
    public let highlights: [String]
    public let contrarian: String
    public let commentCount: Int
    public let cached: Bool?
    public let usage: FeedAiUsage
}

public struct FeedSourceStat: Codable, Sendable, Equatable {
    public var a: Double
    public var b: Double
    public var seenAt: Int64
}

public struct FeedReadingBudget: Codable, Sendable, Equatable {
    public var emaDailyReads: Double
    public var todayDay: String
    public var todayReads: Int

    /// How many posts are read on a usual day. A busy today counts for a quarter.
    public var dailyReads: Int {
        let today = Double(todayReads)
        return Int(floor((emaDailyReads > 0 ? max(emaDailyReads, emaDailyReads * 0.75 + today * 0.25) : today) + 0.5))
    }
    public var pace: FeedReadingPace { dailyReads <= 10 ? .light : dailyReads <= 30 ? .steady : .avid }
}

/// How much someone reads.
public enum FeedReadingPace: String, Sendable {
    case light, steady, avid

    public var label: String { rawValue.capitalized }
    /// How many posts from outside their taste suit that.
    public var serendipity: Double {
        switch self {
        case .light: 0.12
        case .steady: 0.16
        case .avid: 0.22
        }
    }
}

public struct FeedTasteProfile: Codable, Sendable, Equatable {
    public var lang: String
    public var interestPrompt: String
    public var labelWeights: [String: Double]
    public var authorWeights: [String: Double]
    public var kindWeights: [String: Double]
    public var sourceWeights: [String: Double]?
    public var learnedLabels: [String: Double]
    public var learnedAuthors: [String: Double]
    public var learnedKinds: [String: Double]
    public var learnedKeywords: [String: Double]?
    public var sourceStats: [String: FeedSourceStat]?
    public var posVec: String?
    public var negVec: String?
    public var readingBudget: FeedReadingBudget?
    public var serendipity: Double
    public var autoDigest: Bool
    public var autoDigestSources: [String]?
    public var autoSummarizePosts: Bool?
    public var autoSummarizePostSources: [String]?
    public var autoSummarizeComments: Bool?
    public var autoSummarizeSources: [String]?
    public var morningBriefingHour: Int?
    public var tzOffsetMinutes: Int
    public var timeZone: String
    public var morningBriefingPush: Bool
    public var lastMorningBriefingDay: String
    public var checkinDismissedAt: Int64
    public var updatedAt: Int64

    public init(
        lang: String = "",
        interestPrompt: String = "",
        labelWeights: [String: Double] = [:],
        authorWeights: [String: Double] = [:],
        kindWeights: [String: Double] = [:],
        sourceWeights: [String: Double]? = nil,
        learnedLabels: [String: Double] = [:],
        learnedAuthors: [String: Double] = [:],
        learnedKinds: [String: Double] = [:],
        learnedKeywords: [String: Double]? = nil,
        sourceStats: [String: FeedSourceStat]? = nil,
        posVec: String? = nil,
        negVec: String? = nil,
        readingBudget: FeedReadingBudget? = nil,
        serendipity: Double = 0.15,
        autoDigest: Bool = false,
        autoDigestSources: [String]? = nil,
        autoSummarizePosts: Bool? = nil,
        autoSummarizePostSources: [String]? = nil,
        autoSummarizeComments: Bool? = nil,
        autoSummarizeSources: [String]? = nil,
        morningBriefingHour: Int? = nil,
        tzOffsetMinutes: Int = 0,
        timeZone: String = "",
        morningBriefingPush: Bool = false,
        lastMorningBriefingDay: String = "",
        checkinDismissedAt: Int64 = 0,
        updatedAt: Int64 = 0
    ) {
        self.lang = lang
        self.interestPrompt = interestPrompt
        self.labelWeights = labelWeights
        self.authorWeights = authorWeights
        self.kindWeights = kindWeights
        self.sourceWeights = sourceWeights
        self.learnedLabels = learnedLabels
        self.learnedAuthors = learnedAuthors
        self.learnedKinds = learnedKinds
        self.learnedKeywords = learnedKeywords
        self.sourceStats = sourceStats
        self.posVec = posVec
        self.negVec = negVec
        self.readingBudget = readingBudget
        self.serendipity = serendipity
        self.autoDigest = autoDigest
        self.autoDigestSources = autoDigestSources
        self.autoSummarizePosts = autoSummarizePosts
        self.autoSummarizePostSources = autoSummarizePostSources
        self.autoSummarizeComments = autoSummarizeComments
        self.autoSummarizeSources = autoSummarizeSources
        self.morningBriefingHour = morningBriefingHour
        self.tzOffsetMinutes = tzOffsetMinutes
        self.timeZone = timeZone
        self.morningBriefingPush = morningBriefingPush
        self.lastMorningBriefingDay = lastMorningBriefingDay
        self.checkinDismissedAt = checkinDismissedAt
        self.updatedAt = updatedAt
    }
}

public struct FeedTasteProfilePatch: Encodable, Sendable {
    public var lang: String?
    public var interestPrompt: String?
    public var labelWeights: [String: Double]?
    public var authorWeights: [String: Double]?
    public var kindWeights: [String: Double]?
    public var sourceWeights: [String: Double]?
    public var serendipity: Double?
    public var autoDigest: Bool?
    public var autoDigestSources: [String]?
    public var autoSummarizePosts: Bool?
    public var autoSummarizePostSources: [String]?
    public var autoSummarizeComments: Bool?
    public var autoSummarizeSources: [String]?
    /// Double-optional so `.some(nil)` explicitly encodes `null` (disabling Morning Briefing), while `nil` omits the field.
    public var morningBriefingHour: Int??
    public var tzOffsetMinutes: Int?
    public var timeZone: String?
    public var morningBriefingPush: Bool?
    public var resetLearned: Bool?
    public var dismissCheckIn: Bool?

    public init(
        lang: String? = nil,
        interestPrompt: String? = nil,
        labelWeights: [String: Double]? = nil,
        authorWeights: [String: Double]? = nil,
        kindWeights: [String: Double]? = nil,
        sourceWeights: [String: Double]? = nil,
        serendipity: Double? = nil,
        autoDigest: Bool? = nil,
        autoDigestSources: [String]? = nil,
        autoSummarizePosts: Bool? = nil,
        autoSummarizePostSources: [String]? = nil,
        autoSummarizeComments: Bool? = nil,
        autoSummarizeSources: [String]? = nil,
        morningBriefingHour: Int?? = nil,
        tzOffsetMinutes: Int? = nil,
        timeZone: String? = nil,
        morningBriefingPush: Bool? = nil,
        resetLearned: Bool? = nil,
        dismissCheckIn: Bool? = nil
    ) {
        self.lang = lang
        self.interestPrompt = interestPrompt
        self.labelWeights = labelWeights
        self.authorWeights = authorWeights
        self.kindWeights = kindWeights
        self.sourceWeights = sourceWeights
        self.serendipity = serendipity
        self.autoDigest = autoDigest
        self.autoDigestSources = autoDigestSources
        self.autoSummarizePosts = autoSummarizePosts
        self.autoSummarizePostSources = autoSummarizePostSources
        self.autoSummarizeComments = autoSummarizeComments
        self.autoSummarizeSources = autoSummarizeSources
        self.morningBriefingHour = morningBriefingHour
        self.tzOffsetMinutes = tzOffsetMinutes
        self.timeZone = timeZone
        self.morningBriefingPush = morningBriefingPush
        self.resetLearned = resetLearned
        self.dismissCheckIn = dismissCheckIn
    }

    private enum CodingKeys: String, CodingKey {
        case lang, interestPrompt, labelWeights, authorWeights, kindWeights, sourceWeights
        case serendipity, autoDigest, autoDigestSources
        case autoSummarizePosts, autoSummarizePostSources
        case autoSummarizeComments, autoSummarizeSources
        case morningBriefingHour, tzOffsetMinutes, timeZone, morningBriefingPush, resetLearned, dismissCheckIn
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(lang, forKey: .lang)
        try c.encodeIfPresent(interestPrompt, forKey: .interestPrompt)
        try c.encodeIfPresent(labelWeights, forKey: .labelWeights)
        try c.encodeIfPresent(authorWeights, forKey: .authorWeights)
        try c.encodeIfPresent(kindWeights, forKey: .kindWeights)
        try c.encodeIfPresent(sourceWeights, forKey: .sourceWeights)
        try c.encodeIfPresent(serendipity, forKey: .serendipity)
        try c.encodeIfPresent(autoDigest, forKey: .autoDigest)
        try c.encodeIfPresent(autoDigestSources, forKey: .autoDigestSources)
        try c.encodeIfPresent(autoSummarizePosts, forKey: .autoSummarizePosts)
        try c.encodeIfPresent(autoSummarizePostSources, forKey: .autoSummarizePostSources)
        try c.encodeIfPresent(autoSummarizeComments, forKey: .autoSummarizeComments)
        try c.encodeIfPresent(autoSummarizeSources, forKey: .autoSummarizeSources)
        if let hourOpt = morningBriefingHour {
            if let hour = hourOpt {
                try c.encode(hour, forKey: .morningBriefingHour)
            } else {
                try c.encodeNil(forKey: .morningBriefingHour)
            }
        }
        try c.encodeIfPresent(tzOffsetMinutes, forKey: .tzOffsetMinutes)
        try c.encodeIfPresent(timeZone, forKey: .timeZone)
        try c.encodeIfPresent(morningBriefingPush, forKey: .morningBriefingPush)
        try c.encodeIfPresent(resetLearned, forKey: .resetLearned)
        try c.encodeIfPresent(dismissCheckIn, forKey: .dismissCheckIn)
    }
}

public struct FeedCardAi: Codable, Sendable, Equatable {
    public let cardId: String
    public let vaultId: String
    public let lang: String
    public let labels: [String]
    public let summary: String
    public let detailSummary: String?
    public let clusterKey: String
    public let clusterTitle: String
    public let kind: String
    public let quality: Int
    public let entities: [String]
    public let updatedAt: Int64

    public init(
        cardId: String,
        vaultId: String,
        lang: String,
        labels: [String],
        summary: String,
        detailSummary: String? = nil,
        clusterKey: String,
        clusterTitle: String,
        kind: String,
        quality: Int,
        entities: [String],
        updatedAt: Int64
    ) {
        self.cardId = cardId
        self.vaultId = vaultId
        self.lang = lang
        self.labels = labels
        self.summary = summary
        self.detailSummary = detailSummary
        self.clusterKey = clusterKey
        self.clusterTitle = clusterTitle
        self.kind = kind
        self.quality = quality
        self.entities = entities
        self.updatedAt = updatedAt
    }
}

public struct FeedConfiguredSource: Codable, Sendable, Equatable, Hashable {
    public let vaultId: String
    public let key: String

    public init(vaultId: String, key: String) {
        self.vaultId = vaultId
        self.key = key
    }
}

public struct FeedDigestStateResponse: Codable, Sendable, Equatable {
    public let enrichments: [FeedCardAi]
    public let profile: FeedTasteProfile
    public let votes: [String: Int]
    public let saved: [String: Int64]?
    public let unenrichedCount: Int
    public let usage: FeedAiUsage
    public let aiAvailable: Bool
    public let configuredSources: [FeedConfiguredSource]?
    public let latestMorningBriefing: FeedBriefing?
    /// What each post is about, as numbers, to rank it by what was read before.
    public let embeddings: [String: String]?
    public let discoveries: [FeedBoardDiscovery]?
    /// Posts scrolled past unopened, on any device. Nil from a server that doesn't count them.
    public let passes: [String: FeedPass]?

    public init(
        enrichments: [FeedCardAi],
        profile: FeedTasteProfile,
        votes: [String: Int],
        saved: [String: Int64]? = nil,
        unenrichedCount: Int,
        usage: FeedAiUsage,
        aiAvailable: Bool,
        configuredSources: [FeedConfiguredSource]? = nil,
        latestMorningBriefing: FeedBriefing? = nil,
        embeddings: [String: String]? = nil,
        discoveries: [FeedBoardDiscovery]? = nil,
        passes: [String: FeedPass]? = nil
    ) {
        self.enrichments = enrichments
        self.profile = profile
        self.votes = votes
        self.saved = saved
        self.unenrichedCount = unenrichedCount
        self.usage = usage
        self.aiAvailable = aiAvailable
        self.configuredSources = configuredSources
        self.latestMorningBriefing = latestMorningBriefing
        self.embeddings = embeddings
        self.discoveries = discoveries
        self.passes = passes
    }
}

public struct EnrichFeedDigestResponse: Codable, Sendable, Equatable {
    public let enriched: [FeedCardAi]
    public let cacheHits: Int?
    public let freshCount: Int?
    public let remainingUnenriched: Int
    public let usage: FeedAiUsage
    public let embeddings: [String: String]?

    public init(
        enriched: [FeedCardAi],
        cacheHits: Int? = nil,
        freshCount: Int? = nil,
        remainingUnenriched: Int = 0,
        usage: FeedAiUsage,
        embeddings: [String: String]? = nil
    ) {
        self.enriched = enriched
        self.cacheHits = cacheHits
        self.freshCount = freshCount
        self.remainingUnenriched = remainingUnenriched
        self.usage = usage
        self.embeddings = embeddings
    }
}

public struct SaveFeedTasteResponse: Codable, Sendable, Equatable {
    public let profile: FeedTasteProfile
}

public struct FeedFeedbackResponse: Codable, Sendable, Equatable {
    public let profile: FeedTasteProfile
    public let vote: Int
    public let saved: Bool?

    public init(profile: FeedTasteProfile, vote: Int, saved: Bool? = nil) {
        self.profile = profile
        self.vote = vote
        self.saved = saved
    }
}

public struct FeedFeedbackEvent: Codable, Sendable, Equatable, Hashable {
    public let cardId: String
    public let signal: String
    /// A `skip` that lowers the post in For You: seen, then gone past the top. Without it, a skip only teaches taste.
    public let passed: Bool?

    public init(cardId: String, signal: String, passed: Bool? = nil) {
        self.cardId = cardId
        self.signal = signal
        self.passed = passed
    }
}

public struct FeedFeedbackBatchResponse: Codable, Sendable, Equatable {
    public let profile: FeedTasteProfile
    public let processed: Int

    public init(profile: FeedTasteProfile, processed: Int) {
        self.profile = profile
        self.processed = processed
    }
}

public struct RefetchFeedCardResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let syncedAt: Int64
    public let updated: Bool
    public let commentCount: Int?

    public init(ok: Bool = true, syncedAt: Int64, updated: Bool, commentCount: Int? = nil) {
        self.ok = ok
        self.syncedAt = syncedAt
        self.updated = updated
        self.commentCount = commentCount
    }
}

public struct FeedAskCitation: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let cardId: String
    public let note: String
    public var id: String { cardId }

    public init(cardId: String, note: String) {
        self.cardId = cardId
        self.note = note
    }
}

public struct FeedAskResponse: Codable, Sendable, Equatable {
    public let answer: String
    public let citations: [FeedAskCitation]
    public let cardCount: Int
    public let usage: FeedAiUsage

    public init(answer: String, citations: [FeedAskCitation], cardCount: Int, usage: FeedAiUsage) {
        self.answer = answer
        self.citations = citations
        self.cardCount = cardCount
        self.usage = usage
    }
}

public struct FeedBriefingHighlight: Codable, Sendable, Equatable, Identifiable {
    public let title: String
    public let summary: String
    public let cardIds: [String]
    public let labels: [String]
    public var id: String { "\(title)::\(cardIds.joined(separator: ","))" }

    public init(title: String, summary: String, cardIds: [String], labels: [String]) {
        self.title = title
        self.summary = summary
        self.cardIds = cardIds
        self.labels = labels
    }
}

public struct FeedBriefing: Codable, Sendable, Equatable {
    public let scopeKey: String
    public let windowKey: String
    public let label: String
    public let lang: String
    public let headline: String
    public let summary: String
    public let highlights: [FeedBriefingHighlight]
    public let contrarian: String
    public let cardCount: Int
    public let generatedAt: Int64
    public let cached: Bool?

    public init(
        scopeKey: String,
        windowKey: String,
        label: String,
        lang: String,
        headline: String,
        summary: String,
        highlights: [FeedBriefingHighlight],
        contrarian: String,
        cardCount: Int,
        generatedAt: Int64,
        cached: Bool? = nil
    ) {
        self.scopeKey = scopeKey
        self.windowKey = windowKey
        self.label = label
        self.lang = lang
        self.headline = headline
        self.summary = summary
        self.highlights = highlights
        self.contrarian = contrarian
        self.cardCount = cardCount
        self.generatedAt = generatedAt
        self.cached = cached
    }
}

public struct FeedBriefingResponse: Codable, Sendable, Equatable {
    public let briefing: FeedBriefing
    public let usage: FeedAiUsage
    /// Made with posts of PIN or hidden spaces that were unlocked: never kept as the morning one.
    public let includesPrivate: Bool?

    public init(briefing: FeedBriefing, usage: FeedAiUsage, includesPrivate: Bool? = nil) {
        self.briefing = briefing
        self.usage = usage
        self.includesPrivate = includesPrivate
    }
}

public struct FeedFetchLogItem: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let at: Int64
    public let kind: String
    public let platform: String
    public let target: String
    public let source: String
    public let status: String
    public let imported: Int?
    public let updated: Int?
    public let count: Int?
    public let message: String?

    public init(
        id: String,
        at: Int64,
        kind: String,
        platform: String,
        target: String,
        source: String,
        status: String,
        imported: Int? = nil,
        updated: Int? = nil,
        count: Int? = nil,
        message: String? = nil
    ) {
        self.id = id
        self.at = at
        self.kind = kind
        self.platform = platform
        self.target = target
        self.source = source
        self.status = status
        self.imported = imported
        self.updated = updated
        self.count = count
        self.message = message
    }
}

public struct SpaceFeedLogsResponse: Codable, Sendable, Equatable {
    public let logs: [FeedFetchLogItem]

    public init(logs: [FeedFetchLogItem]) {
        self.logs = logs
    }
}

// MARK: - ServerAPI

public extension ServerAPI {
    private static func feedQueryPart(_ raw: String) -> String {
        raw.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed.subtracting(CharacterSet(charactersIn: "&=+?"))) ?? raw
    }

    private static func feedError(data: Data, status: Int) -> Error {
        struct ErrBody: Decodable { let error: String? }
        if let msg = (try? JSONDecoder().decode(ErrBody.self, from: data))?.error, !msg.isEmpty {
            return IntegrationAPIError(message: msg, status: status)
        }
        return APIError.status(status)
    }

    private func feedJson<T: Decodable>(_ type: T.Type, _ path: String, method: String = "GET", body: (any Encodable)? = nil) async throws -> T {
        let (data, status) = try await send(path, method: method, body: body)
        guard (200..<300).contains(status) else { throw Self.feedError(data: data, status: status) }
        return try JSONDecoder().decode(type, from: data)
    }

    func listSpaceFeeds(vaultId: String) async throws -> [SpaceFeedItem] {
        try await feedJson(SpaceFeedListResponse.self, "/vaults/\(Self.part(vaultId))/feeds").feeds
    }

    func createPttBoardFeed(
        vaultId: String,
        pttBoard: String,
        minPush: Int = 0,
        skipAnnouncements: Bool = true,
        title: String? = nil,
        intervalMinutes: Int = 30,
        titleTags: [String] = [],
        keywords: [String] = [],
        authors: [String] = []
    ) async throws -> CreateSpaceFeedResponse {
        struct Body: Encodable, Sendable {
            let kind: String
            let platform: String
            let pttBoard: String
            let minPush: Int
            let skipAnnouncements: Bool
            let intervalMinutes: Int
            let title: String?
            let titleTags: [String]?
            let keywords: [String]?
            let authors: [String]?
        }
        let cleanTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        return try await feedJson(
            CreateSpaceFeedResponse.self,
            "/vaults/\(Self.part(vaultId))/feeds",
            method: "POST",
            body: Body(
                kind: "rss",
                platform: "ptt",
                pttBoard: pttBoard,
                minPush: minPush,
                skipAnnouncements: skipAnnouncements,
                intervalMinutes: intervalMinutes,
                title: cleanTitle,
                titleTags: titleTags.isEmpty ? nil : titleTags,
                keywords: keywords.isEmpty ? nil : keywords,
                authors: authors.isEmpty ? nil : authors
            )
        )
    }

    func createRssFeed(
        vaultId: String,
        url: String,
        platform: String? = nil,
        title: String? = nil,
        intervalMinutes: Int = 30,
        syncNow: Bool? = nil
    ) async throws -> CreateSpaceFeedResponse {
        struct Body: Encodable, Sendable {
            let kind: String
            let url: String
            let platform: String?
            let title: String?
            let intervalMinutes: Int
            let syncNow: Bool?
        }
        return try await feedJson(
            CreateSpaceFeedResponse.self,
            "/vaults/\(Self.part(vaultId))/feeds",
            method: "POST",
            body: Body(
                kind: "rss",
                url: url,
                platform: platform?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
                title: title?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
                intervalMinutes: intervalMinutes,
                syncNow: syncNow
            )
        )
    }

    func createPushBridge(
        vaultId: String,
        platform: String,
        title: String? = nil
    ) async throws -> CreateSpaceFeedResponse {
        struct Body: Encodable, Sendable {
            let kind: String
            let platform: String
            let title: String?
        }
        return try await feedJson(
            CreateSpaceFeedResponse.self,
            "/vaults/\(Self.part(vaultId))/feeds",
            method: "POST",
            body: Body(
                kind: "push",
                platform: platform,
                title: title?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            )
        )
    }

    func updateSpaceFeed(vaultId: String, feedId: String, patch: SpaceFeedPatch) async throws -> CreateSpaceFeedResponse {
        try await feedJson(
            CreateSpaceFeedResponse.self,
            "/vaults/\(Self.part(vaultId))/feeds/\(Self.part(feedId))",
            method: "PATCH",
            body: patch
        )
    }

    func syncSpaceFeedNow(vaultId: String, feedId: String) async throws -> SyncSpaceFeedResponse {
        struct Empty: Encodable, Sendable {}
        return try await feedJson(
            SyncSpaceFeedResponse.self,
            "/vaults/\(Self.part(vaultId))/feeds/\(Self.part(feedId))/sync",
            method: "POST",
            body: Empty()
        )
    }

    func clearSpaceFeedEntries(vaultId: String, keepPinned: Bool = true) async throws -> ClearSpaceFeedResponse {
        struct Body: Encodable, Sendable { let keepPinned: Bool }
        var totalCleared = 0
        var totalKeptPinned = 0
        var totalKeptSaved = 0
        var lastHasMore = false
        for _ in 0..<25 {
            let res = try await feedJson(
                ClearSpaceFeedResponse.self,
                "/vaults/\(Self.part(vaultId))/feeds/clear",
                method: "POST",
                body: Body(keepPinned: keepPinned)
            )
            totalCleared += res.cleared
            totalKeptPinned = max(totalKeptPinned, res.keptPinned)
            totalKeptSaved = max(totalKeptSaved, res.keptSaved ?? 0)
            lastHasMore = res.hasMore == true
            if !lastHasMore || res.cleared == 0 { break }
        }
        return ClearSpaceFeedResponse(cleared: totalCleared, keptPinned: totalKeptPinned, keptSaved: totalKeptSaved, hasMore: lastHasMore)
    }

    func deleteSpaceFeed(vaultId: String, feedId: String) async throws {
        let (data, status) = try await send("/vaults/\(Self.part(vaultId))/feeds/\(Self.part(feedId))", method: "DELETE")
        guard (200..<300).contains(status) else { throw Self.feedError(data: data, status: status) }
    }

    func fetchWebPicture(url: String) async throws -> Data {
        if ShortMediaLink.isDestructiveURL(url) {
            throw NSError(domain: "notes.feeds", code: 400, userInfo: [NSLocalizedDescriptionKey: "Cannot auto-fetch destructive or management URLs."])
        }
        struct Body: Encodable, Sendable { let url: String }
        let (data, status) = try await send("/fetch-image", method: "POST", body: Body(url: url))
        guard (200..<300).contains(status) else { throw Self.feedError(data: data, status: status) }
        return data
    }

    func resolveShortMedia(url: String, password: String? = nil, candidatePasswords: [String]? = nil) async throws -> ShortMediaResolveResponse {
        if ShortMediaLink.isDestructiveURL(url) || ShortMediaLink.parse(url) == nil {
            throw NSError(domain: "notes.feeds", code: 400, userInfo: [NSLocalizedDescriptionKey: "Unsupported or destructive short-media URL."])
        }
        struct Body: Encodable, Sendable {
            let url: String
            let password: String?
            let candidatePasswords: [String]?
        }
        let cleanPwd = password?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        let cleanCands = candidatePasswords?.isEmpty == false ? Array(candidatePasswords!.prefix(4)) : nil
        return try await feedJson(
            ShortMediaResolveResponse.self,
            "/feeds/resolve-short-media",
            method: "POST",
            body: Body(url: url, password: cleanPwd, candidatePasswords: cleanPwd == nil ? cleanCands : nil)
        )
    }

    func pttComments(cardId: String, refresh: Bool = false) async throws -> PttCommentsResponse {
        let suffix = refresh ? "&refresh=1" : ""
        return try await feedJson(
            PttCommentsResponse.self,
            "/feeds/ptt/comments?cardId=\(Self.feedQueryPart(cardId))\(suffix)"
        )
    }

    func summarizePttComments(cardId: String, lang: String? = nil, refresh: Bool = false, force: Bool = false) async throws -> PttCommentsSummaryResponse {
        struct Body: Encodable, Sendable {
            let cardId: String
            let lang: String?
            let refresh: Bool?
            let force: Bool?
        }
        return try await feedJson(
            PttCommentsSummaryResponse.self,
            "/feeds/ptt/comments/summarize",
            method: "POST",
            body: Body(
                cardId: cardId,
                lang: lang?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
                refresh: refresh ? true : nil,
                force: force ? true : nil
            )
        )
    }

    func summarizeDcardComments(cardId: String, lang: String? = nil, force: Bool = false) async throws -> PttCommentsSummaryResponse {
        struct Body: Encodable, Sendable {
            let cardId: String
            let lang: String?
            let force: Bool?
        }
        return try await feedJson(
            PttCommentsSummaryResponse.self,
            "/feeds/dcard/comments/summarize",
            method: "POST",
            body: Body(
                cardId: cardId,
                lang: lang?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
                force: force ? true : nil
            )
        )
    }

    /// `privateSpaces` are the unlocked ones of `Vault.unlockedPrivateFeeds`: sending it, even empty, says this app shows
    /// nothing of a space while it's locked.
    func fetchFeedDigest(vaultId: String? = nil, limit: Int? = nil, lang: String? = nil, privateSpaces: [String]) async throws -> FeedDigestStateResponse {
        var params: [String] = []
        if let vaultId, !vaultId.isEmpty { params.append("vaultId=\(Self.feedQueryPart(vaultId))") }
        if let limit { params.append("limit=\(max(1, min(400, limit)))") }
        if let lang, !lang.isEmpty { params.append("lang=\(Self.feedQueryPart(lang))") }
        params.append("private=\(Self.feedQueryPart(privateSpaces.prefix(50).joined(separator: ",")))")
        let q = params.isEmpty ? "" : "?\(params.joined(separator: "&"))"
        return try await feedJson(FeedDigestStateResponse.self, "/feeds/digest\(q)")
    }

    func enrichFeedDigest(
        cardIds: [String]? = nil,
        vaultId: String? = nil,
        lang: String? = nil,
        maxItems: Int? = nil,
        force: Bool = false
    ) async throws -> EnrichFeedDigestResponse {
        struct Body: Encodable, Sendable {
            let cardIds: [String]?
            let vaultId: String?
            let lang: String?
            let maxItems: Int?
            let force: Bool?
        }
        let cleanIds = cardIds?.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        let cleanVault = vaultId?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        let cleanLang = lang?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        let cleanMax = maxItems.map { max(1, min(10, $0)) }
        return try await feedJson(
            EnrichFeedDigestResponse.self,
            "/feeds/digest/enrich",
            method: "POST",
            body: Body(
                cardIds: cleanIds,
                vaultId: cleanVault,
                lang: cleanLang,
                maxItems: cleanMax,
                force: force ? true : nil
            )
        )
    }

    func saveFeedTasteProfile(_ patch: FeedTasteProfilePatch) async throws -> FeedTasteProfile {
        try await feedJson(SaveFeedTasteResponse.self, "/feeds/taste", method: "PUT", body: patch).profile
    }

    func sendFeedFeedback(cardId: String, signal: String) async throws -> FeedFeedbackResponse {
        struct Body: Encodable, Sendable {
            let cardId: String
            let signal: String
        }
        return try await feedJson(
            FeedFeedbackResponse.self,
            "/feeds/feedback",
            method: "POST",
            body: Body(cardId: cardId, signal: signal)
        )
    }

    func sendFeedFeedbackBatch(events: [FeedFeedbackEvent]) async throws -> FeedFeedbackBatchResponse {
        struct Body: Encodable, Sendable {
            let events: [FeedFeedbackEvent]
        }
        let capped = Array(events.prefix(20))
        return try await feedJson(
            FeedFeedbackBatchResponse.self,
            "/feeds/feedback/batch",
            method: "POST",
            body: Body(events: capped)
        )
    }

    func refetchFeedCard(vaultId: String, cardId: String) async throws -> RefetchFeedCardResponse {
        struct Body: Encodable, Sendable {
            let cardId: String
        }
        return try await feedJson(
            RefetchFeedCardResponse.self,
            "/vaults/\(Self.part(vaultId))/feeds/refetch-card",
            method: "POST",
            body: Body(cardId: cardId)
        )
    }

    func askMyFeed(
        question: String,
        windowKey: String = "30d",
        label: String? = nil,
        vaultId: String? = nil,
        privateSpaces: [String] = [],
        lang: String? = nil
    ) async throws -> FeedAskResponse {
        struct Body: Encodable, Sendable {
            let question: String
            let windowKey: String
            let label: String?
            let vaultId: String?
            let privateSpaces: [String]
            let lang: String?
        }
        return try await feedJson(
            FeedAskResponse.self,
            "/feeds/ask",
            method: "POST",
            body: Body(
                question: String(question.trimmingCharacters(in: .whitespacesAndNewlines).prefix(500)),
                windowKey: windowKey,
                label: label?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
                vaultId: vaultId?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
                privateSpaces: Array(privateSpaces.prefix(50)),
                lang: lang?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            )
        )
    }

    func fetchFeedBriefing(
        windowKey: String = "7d",
        label: String? = nil,
        vaultId: String? = nil,
        privateSpaces: [String] = [],
        lang: String? = nil,
        force: Bool = false
    ) async throws -> FeedBriefingResponse {
        struct Body: Encodable, Sendable {
            let windowKey: String
            let label: String?
            let vaultId: String?
            let privateSpaces: [String]
            let lang: String?
            let force: Bool?
        }
        return try await feedJson(
            FeedBriefingResponse.self,
            "/feeds/briefing",
            method: "POST",
            body: Body(
                windowKey: windowKey,
                label: label?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
                vaultId: vaultId?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
                privateSpaces: Array(privateSpaces.prefix(50)),
                lang: lang?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
                force: force ? true : nil
            )
        )
    }

    func listSpaceFeedLogs(vaultId: String, kind: String? = nil, limit: Int = 80) async throws -> [FeedFetchLogItem] {
        var params = ["limit=\(max(1, min(100, limit)))"]
        if let kind = kind?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty {
            params.append("kind=\(Self.feedQueryPart(kind))")
        }
        let q = "?\(params.joined(separator: "&"))"
        return try await feedJson(SpaceFeedLogsResponse.self, "/vaults/\(Self.part(vaultId))/feeds/logs\(q)").logs
    }

    func clearSpaceFeedLogs(vaultId: String) async throws {
        let (data, status) = try await send("/vaults/\(Self.part(vaultId))/feeds/logs", method: "DELETE")
        guard (200..<300).contains(status) else { throw Self.feedError(data: data, status: status) }
    }
}
